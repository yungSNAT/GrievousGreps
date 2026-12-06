import type { Node } from "web-tree-sitter";
import type { RawEdge } from "./extract.js";

interface Member {
  name: string;
  id?: string;
  required?: number;
  maximum?: number;
  inheritable?: boolean;
  /** Marked `override` or `new`, so it is the base method of its signature or hides it. */
  hides?: boolean;
  /** Each parameter's modifiers and type, kept only when every type is predefined: only then does a spelling name one type. */
  signature?: string;
  /** A field's or property's declared type, by its simple name; "event" for an event. */
  type?: string;
}

export interface CsharpClass {
  key: string;
  name: string;
  /** A `delegate` type declaration, recorded so a field or property of that type is known to be invocable. */
  delegate?: boolean;
  /** An interface declaration: a base list that starts with one has no base class. */
  interface?: boolean;
  /** Absent without a base list; null when its first entry names no class this lookup can find. */
  base?: string | null;
  partial: boolean;
  members: Member[];
}

const named = (node: Node, kind: string) => node.namedChildren.find(child => child.type === kind);
const modifiers = (node: Node) => node.namedChildren.filter(child => child.type === "modifier").map(child => child.text);
const field = (node: Node, name: string) => node.childForFieldName(name)?.text;
const typeKey = (space: string, name: string, arity: number) => `${space}.${name}\`${arity}`;
// C# holds 2 identifiers the same after `@` and Unicode escapes, so every comparison reads them decoded.
const identifier = (name: string) => name.replace(/^@/, "")
  .replace(/\\u([\da-fA-F]{4})|\\U(000[\da-fA-F]{5}|0010[\da-fA-F]{4})/g, (_, short, long) => String.fromCodePoint(parseInt(short ?? long, 16)));
const simpleType = (type: string | undefined) => type?.split(/[<?]/)[0].split(/[.:]/).pop()!.trim();
const countArguments = (list: Node | null | undefined) => list?.namedChildren.filter(n => !n.isExtra).length ?? 0;
// Members under `#if` count in every configuration: a conditional field still hides a base method, and a conditional method is one more overload.
const membersOf = (node: Node | null): Node[] => node?.namedChildren.flatMap(n => n.type.startsWith("preproc_") ? membersOf(n) : [n]) ?? [];

/** The named nodes with no named children under each node: identifiers, lambda parameters, keywords and literals. */
function leaves(nodes: (Node | null | undefined)[]): Node[] {
  const found: Node[] = [], stack = nodes.filter((n): n is Node => !!n);
  for (let n = stack.pop(); n; n = stack.pop()) {
    if (n.namedChildCount) stack.push(...n.namedChildren);
    else found.push(n);
  }
  return found;
}

// A file-scoped namespace is a sibling of its classes. Block namespaces enclose them.
function namespaceOf(declaration: Node, fileNamespace: string): string | undefined {
  const parts = [];
  for (let n = declaration.parent; n; n = n.parent) {
    if (n.type === "namespace_declaration") parts.unshift(field(n, "name"));
    // A class under `#if` is read in every configuration; one declared in 2 arms is then declared twice.
    else if (n.type !== "declaration_list" && n.type !== "compilation_unit" && !n.type.startsWith("preproc_")) return undefined;
  }
  return [fileNamespace, ...parts].filter(Boolean).join(".").replace(/\s/g, "");
}

function classBase(declaration: Node, space: string, aliases: Set<string>): string | null | undefined {
  // A class has at most one class base, written first. Only a matching class
  // declaration in the same namespace can supply an inherited instance method here.
  const base = named(declaration, "base_list")?.namedChildren.find(child => !child.isExtra);
  if (!base) return undefined;
  const generic = base.type === "generic_name";
  const name = generic || base.type === "identifier" ? identifier((generic ? named(base, "identifier")! : base).text) : undefined;
  const arity = generic ? countArguments(named(base, "type_argument_list")) : 0;
  return name === undefined || aliases.has(name) || (generic && !arity) ? null : typeKey(space, name, arity);
}

type Site = Pick<RawEdge, "viaMember" | "recvType" | "argCount">;

/** Collect lexical calls separately from explicit receiver calls, which the tags query also captures. */
export function csharpClasses(
  root: Node, rel: string, defs: ReadonlyArray<{ startIndex: number; id: string }>, raw: RawEdge[],
): Map<number, Site> {
  const sites = new Map<number, Site>();
  // A file-scoped namespace may sit under `#if`; with one in each arm, no class here has one known namespace.
  const spaces = root.descendantsOfType("file_scoped_namespace_declaration");
  if (root.hasError || spaces.length > 1) return sites;
  const ids = new Map(defs.map(d => [d.startIndex, d.id]));
  const fileNamespace = spaces[0]?.childForFieldName("name")?.text ?? "";
  const aliases = new Set(root.descendantsOfType("using_directive")
    .filter(n => n.children.some(c => c.type === "=")).map(n => identifier(field(n, "name")!)));
  for (const decl of root.descendantsOfType(["delegate_declaration", "interface_declaration"])) {
    const name = identifier(field(decl, "name")!);
    const delegate = decl.type === "delegate_declaration";
    const space = namespaceOf(decl, fileNamespace);
    if (!delegate && space === undefined) continue;
    const key = delegate ? "" : `${modifiers(decl).includes("file") ? rel : ""}${typeKey(space!, name, countArguments(named(decl, "type_parameter_list")))}`;
    raw.push({ source: rel, file: rel, relation: "extends", csharpClass: { key, name, delegate, interface: !delegate, partial: false, members: [] } });
  }
  for (const decl of root.descendantsOfType("class_declaration")) {
    const space = namespaceOf(decl, fileNamespace);
    const id = ids.get(decl.startIndex);
    // A nested class is not read; calls in it keep the name lookup.
    if (space === undefined || !id) continue;
    const name = identifier(decl.childForFieldName("name")!.text);
    // A `file` type is seen only in its file, where no key names it as a base.
    const key = `${modifiers(decl).includes("file") ? rel : ""}${typeKey(space, name, countArguments(named(decl, "type_parameter_list")))}`;
    const members: Member[] = [];
    const base = classBase(decl, space, aliases);
    const shape = { key, name, base, members, partial: modifiers(decl).includes("partial") };
    raw.push({ source: id, file: rel, relation: "extends", csharpClass: shape });
    for (const member of membersOf(decl.childForFieldName("body"))) {
      const mods = modifiers(member);
      // `private protected` and `internal` reach a derived class in the same assembly, as a same-namespace base nearly always is.
      const inheritable = mods.some(m => m === "public" || m === "protected" || m === "internal");
      if (member.type !== "method_declaration") {
        // An explicit interface implementation is no member by its simple name, so it neither hides nor is invoked.
        if (named(member, "explicit_interface_specifier")) continue;
        const event = member.type === "event_field_declaration" || member.type === "event_declaration";
        const declaration = named(member, "variable_declaration");
        // A nested type is not invoked by a call, so a nested delegate's return type says nothing.
        const type = event ? "event" : member.type === "delegate_declaration" ? undefined : simpleType(field(declaration ?? member, "type"));
        const name = field(member, "name");
        if (name) members.push({ name: identifier(name), inheritable, type });
        for (const v of declaration?.namedChildren.filter(n => n.type === "variable_declarator" && n.childForFieldName("name")) ?? []) {
          members.push({ name: identifier(field(v, "name")!), inheritable, type });
        }
        continue;
      }
      const parameters = member.childForFieldName("parameters")!;
      const fixed = parameters.namedChildren.filter(p => p.type === "parameter");
      const variadic = parameters.children.findIndex(p => p.type === "params");
      const predefined = !named(member, "type_parameter_list") && variadic < 0 && fixed.every(p => p.childForFieldName("type")?.type === "predefined_type");
      // An explicit interface implementation is no member by its simple name, though its calls are read.
      if (!named(member, "explicit_interface_specifier")) members.push({
        name: identifier(member.childForFieldName("name")!.text), id: ids.get(member.startIndex)!,
        required: fixed.filter(p => !p.children.some(c => c.type === "=")).length,
        maximum: variadic < 0 ? fixed.length : undefined,
        // Everything written before each parameter's name: attributes, modifiers and the type.
        signature: predefined ? fixed.map(p => p.children.filter(c => c.endIndex <= p.childForFieldName("name")!.startIndex).map(c => c.text).join(" ")).join(",") : undefined,
        // A method under `#if` may be compiled out, so it hides nothing for certain.
        hides: !member.parent!.type.startsWith("preproc_") && (mods.includes("override") || mods.includes("new")), inheritable,
      });
      if (mods.includes("static")) continue;
      // Local scopes are not modelled. A name the method or a primary constructor uses other than as a bare call or
      // after a dot may be a local in scope at the call (a parameter, variable, pattern, query name or anything else),
      // so its calls keep the name lookup. A local function declared in a block is the only local read: its scope is the block.
      const used = new Set<string>();
      const functions: Node[] = [];
      for (const leaf of leaves([named(decl, "parameter_list"), parameters, member.childForFieldName("body")])) {
        const parent = leaf.parent!;
        if (parent.type === "local_function_statement" && parent.parent!.type === "block" && parent.childForFieldName("name")!.id === leaf.id) functions.push(parent);
        else if (parent.type !== "invocation_expression" && leaf.previousSibling?.type !== ".") used.add(identifier(leaf.text));
      }
      for (const call of member.descendantsOfType("invocation_expression")) {
        const fn = call.childForFieldName("function");
        if (fn?.type !== "identifier" || used.has(identifier(fn.text))) continue;
        const local = functions.some(f => identifier(field(f, "name")!) === identifier(fn.text) && f.parent!.startIndex <= fn.startIndex && fn.endIndex <= f.parent!.endIndex);
        // The receiver is named by its class declaration's node id, which a repeated key cannot confuse.
        sites.set(fn.startIndex, {
          viaMember: true, recvType: local ? undefined : id,
          argCount: countArguments(call.childForFieldName("arguments")),
        });
      }
    }
  }
  return sites;
}

type Declaration = CsharpClass & { id: string; folder: string; byName: Map<string, Member[]> };
type CsharpIndex = ReturnType<typeof indexCsharpClasses>;

function push<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function indexCsharpClasses(edges: RawEdge[]) {
  const byId = new Map<string, Declaration>();
  const byKey = new Map<string, Declaration[]>();
  const delegates = new Set(["Action", "Func"]);
  const interfaces = new Set<string>();
  for (const { source, file, csharpClass: shape } of edges) {
    if (!shape) continue;
    if (shape.delegate) {
      delegates.add(shape.name);
      continue;
    }
    if (shape.interface) {
      interfaces.add(shape.key);
      continue;
    }
    const declaration = { ...shape, id: source, folder: file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1), byName: new Map<string, Member[]>() };
    for (const member of shape.members) push(declaration.byName, member.name, member);
    byId.set(source, declaration);
    push(byKey, shape.key, declaration);
  }
  return { byId, byKey, delegates, interfaces };
}

/** A key's declarations when they are one class: a single declaration, or partial parts in one folder. */
export function oneClass({ byKey }: CsharpIndex, key: string): Declaration[] | undefined {
  const list = byKey.get(key);
  return list && (list.length === 1 || list.every(d => d.partial && d.folder === list[0].folder)) ? list : undefined;
}

/** Why a call keeps the name lookup: each names the condition of `csharpMethod` that failed. */
export type Unresolved = "partial" | "base" | "member" | "overload" | "object" | "undeclared";
export type CsharpCall = { kind: "method"; target: string } | { kind: "local" } | { kind: "delegate" } | { kind: "lookup"; reason: Unresolved };

const objectMethod = (name: string, signature = ""): Member => {
  const count = signature ? signature.split(",").length : 0;
  return { name, signature, required: count, maximum: count, inheritable: true };
};
// Every chain ends at `object`, whose methods are known without the index.
const objectMethods = [
  objectMethod("Equals", "object"), objectMethod("Equals", "object,object"), objectMethod("ReferenceEquals", "object,object"),
  objectMethod("GetHashCode"), objectMethod("GetType"), objectMethod("ToString"), objectMethod("MemberwiseClone"), objectMethod("Finalize"),
];

/**
 * The one rule for an unqualified call in an instance method. It names a method only when all of these hold, and
 * otherwise leaves the call to the name lookup ({ kind: "lookup" } with the condition that failed):
 * 1. partial: no class from the caller's up to the root is partial, since a part may be generated or unindexed.
 * 2. base: every base is one indexed class keyed by its simple name in the deriving class's namespace, and the
 *    root's base is `object` (no base list, or one that starts with an interface the repository declares).
 *    An external class, a base in a parent namespace or through a `using`, an alias, a qualified name,
 *    a key 2 classes declare and a cycle all fail.
 * 3. member: the nearest member of the name is a method, or a delegate-typed field, property or event, which is
 *    what the call invokes ({ kind: "delegate" }); any other member of the name hides what C# reads past.
 * 4. overload: of the accessible methods of the name on the chain and on `object` that take the argument count,
 *    exactly one exists, or each nearer one is marked `override` or `new` and repeats the farthest one's
 *    signature in predefined types only. Generic classes and methods pass only through the first case.
 * 5. object: the method chosen is the repository's, not one of `object`'s.
 * A local function in a block that encloses the call is what it invokes ({ kind: "local" }).
 */
export function csharpMethod(index: CsharpIndex, call: RawEdge): CsharpCall {
  if (call.recvType === undefined) return { kind: "local" };
  const lookup = (reason: Unresolved): CsharpCall => ({ kind: "lookup", reason });
  const name = identifier(call.name!), count = call.argCount!;
  const takes = (m: Member) => count >= m.required! && (m.maximum === undefined || count <= m.maximum);
  const found: Member[] = [];
  const keys = new Set<string>();
  for (let level = index.byId.get(call.recvType)!, own = true; ; own = false) {
    if (level.partial) return lookup("partial");
    keys.add(level.key);
    // C# passes over inaccessible members and inapplicable methods before preferring the most derived class.
    const members = (level.byName.get(name) ?? []).filter(m => own || m.inheritable);
    // Fields, properties, events and nested types; a method found nearer hides them.
    const values = members.filter(m => m.required === undefined);
    if (values.length && !found.length) return values.every(m => m.type === "event" || index.delegates.has(m.type!)) ? { kind: "delegate" } : lookup("member");
    found.push(...members.filter(m => m.required !== undefined && takes(m)));
    const base = level.base;
    if (base === undefined || (base && index.interfaces.has(base) && !index.byKey.has(base))) break;
    const next = base ? index.byKey.get(base) : undefined;
    if (next?.length !== 1 || index.interfaces.has(base!) || keys.has(base!)) return lookup("base");
    level = next[0];
  }
  found.push(...objectMethods.filter(m => m.name === name && takes(m)));
  const [chosen] = found;
  if (!chosen) return lookup("undeclared");
  const one = found.length === 1 || found.every((m, i) => m.signature !== undefined && m.signature === chosen.signature && (m.hides || i === found.length - 1));
  if (!one) return lookup("overload");
  return chosen.id ? { kind: "method", target: chosen.id } : lookup("object");
}
