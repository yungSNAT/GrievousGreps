import type { Node } from "web-tree-sitter";
import type { RawEdge } from "./extract.js";

interface Member {
  name: string;
  id?: string;
  required?: number;
  maximum?: number;
  inheritable?: boolean;
  /** A partial method's declaration and implementation are one method, linked at its body. */
  partial?: boolean;
  body?: boolean;
  /** Type parameter count and each parameter's modifiers and type as written: an override or `new` method repeats them. */
  signature?: string;
  /** A field's or property's declared type, by its simple name; "event" for an event. */
  type?: string;
}

export interface CsharpClass {
  key: string;
  name: string;
  /** A `delegate` type declaration, recorded so a field or property of that type is known to be invocable. */
  delegate?: boolean;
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
// Members under `#if` count in every configuration, so a conditional declaration still hides a base method.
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
  for (const decl of root.descendantsOfType("delegate_declaration")) {
    raw.push({ source: rel, file: rel, relation: "extends", csharpClass: { key: "", name: identifier(field(decl, "name")!), delegate: true, partial: false, members: [] } });
  }
  for (const decl of root.descendantsOfType("class_declaration")) {
    const space = namespaceOf(decl, fileNamespace);
    const id = ids.get(decl.startIndex);
    // A nested class is not read; calls in it keep the name lookup.
    if (space === undefined || !id) continue;
    const name = identifier(decl.childForFieldName("name")!.text);
    const key = typeKey(space, name, countArguments(named(decl, "type_parameter_list")));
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
      // An explicit interface implementation is no member by its simple name, though its calls are read.
      if (!named(member, "explicit_interface_specifier")) members.push({
        name: identifier(member.childForFieldName("name")!.text), id: ids.get(member.startIndex)!,
        required: fixed.filter(p => !p.children.some(c => c.type === "=")).length,
        maximum: variadic < 0 ? fixed.length : undefined,
        signature: [
          countArguments(named(member, "type_parameter_list")), ...fixed.map(p => [...modifiers(p), field(p, "type")].join(" ")),
          variadic < 0 ? "" : `params ${parameters.children[variadic + 1].text}`,
        ].join(),
        inheritable, partial: mods.includes("partial"), body: !!member.childForFieldName("body"),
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
  for (const { source, file, csharpClass: shape } of edges) {
    if (!shape) continue;
    if (shape.delegate) {
      delegates.add(shape.name);
      continue;
    }
    const declaration = { ...shape, id: source, folder: file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1), byName: new Map<string, Member[]>() };
    for (const member of shape.members) push(declaration.byName, member.name, member);
    byId.set(source, declaration);
    push(byKey, shape.key, declaration);
  }
  return { byId, byKey, delegates };
}

/** A key's declarations when they are one class: a single declaration, or partial parts in one folder. */
export function oneClass({ byKey }: CsharpIndex, key: string): Declaration[] | undefined {
  const list = byKey.get(key);
  return list && (list.length === 1 || list.every(d => d.partial && d.folder === list[0].folder)) ? list : undefined;
}

export type CsharpCall = { kind: "method"; target: string } | { kind: "local" } | { kind: "delegate" } | null;

/**
 * What an unqualified call settles on positive evidence alone: the method found on the caller's class
 * chain, or no method because a local function or a delegate-typed member of that name is what is invoked.
 * null leaves the call to the name lookup, and is the answer to everything else, including a name
 * the chain does not declare: a part, base or import the index does not hold may declare it.
 * Arguments are counted, not typed: a method is chosen only when one alone on the whole chain accepts that many,
 * counting an override or `new` method with the signature of a base method as that method. Ambiguous calls stay unresolved.
 */
export function csharpMethod(index: CsharpIndex, call: RawEdge): CsharpCall {
  if (call.recvType === undefined) return { kind: "local" };
  const self = index.byId.get(call.recvType)!;
  const name = identifier(call.name!);
  // The caller's own declaration is its class, even when another project repeats the key.
  let parts = self.partial ? oneClass(index, self.key) : [self];
  const visited = new Set<string>();
  let chosen: Member | undefined;
  for (let own = true; parts && !visited.has(parts[0].key); own = false) {
    visited.add(parts[0].key);
    // C# passes over inaccessible members and inapplicable methods before preferring the most derived class.
    const found = parts.flatMap(p => p.byName.get(name) ?? []).filter(m => own || m.inheritable);
    const values = found.filter(m => !m.id);
    // Only a delegate-typed field, property or event is invoked by the call; another type hides nothing.
    // A method found nearer hides them.
    if (values.length && !chosen) return values.every(m => m.type === "event" || index.delegates.has(m.type!)) ? { kind: "delegate" } : null;
    const count = call.argCount!;
    const matches = found.filter(m => count >= m.required! && (m.maximum === undefined || count <= m.maximum));
    const bodies = matches.every(m => m.partial) ? matches.filter(m => m.body) : matches;
    // Overloads that take the count need argument types to choose, here or on a base: C# takes the nearest
    // one that the types fit, which may be a base's. The name lookup decides instead.
    if (chosen ? matches.some(m => m.signature !== chosen!.signature) : bodies.length > 1) return null;
    chosen ??= bodies[0];
    // Usually one part names the base; parts naming different ones are not read.
    const bases = new Set(parts.map(p => p.base));
    bases.delete(undefined);
    const [base] = bases;
    parts = bases.size === 1 && base ? oneClass(index, base) : undefined;
    // A base name 2 classes declare could be either, so neither's methods are known.
    if (!parts && base && index.byKey.has(base)) return null;
  }
  return chosen ? { kind: "method", target: chosen.id! } : null;
}
