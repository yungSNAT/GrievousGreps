import type { Node } from "web-tree-sitter";
import type { RawEdge } from "./extract.js";

interface Member {
  name: string;
  id?: string;
  required?: number;
  maximum?: number;
  inheritable?: boolean;
  static?: boolean;
  /** A partial method's declaration and implementation are one method, linked at its body. */
  partial?: boolean;
  body?: boolean;
}

export interface CsharpClass {
  key: string;
  name: string;
  /** A declaration this file holds but the index does not read, so no class of its name is read whole. */
  unread?: boolean;
  /** Absent without a base list; null when its first entry names no class this lookup can find. */
  base?: string | null;
  partial: boolean;
  members: Member[];
}

const named = (node: Node, kind: string) => node.namedChildren.find(child => child.type === kind);
const modifiers = (node: Node) => node.namedChildren.filter(child => child.type === "modifier").map(child => child.text);
const field = (node: Node, name: string) => node.childForFieldName(name)?.text;
const typeKey = (space: string, name: string, arity: number) => `${space}.${name}\`${arity}`;
const identifier = (name: string) => name.replace(/^@/, "");
const countArguments = (list: Node | null | undefined) => list?.namedChildren.filter(n => !n.isExtra).length ?? 0;
// Members under `#if` count in every configuration, so a conditional declaration still hides a base method.
const membersOf = (node: Node | null): Node[] => node?.namedChildren.flatMap(n => n.type.startsWith("preproc_") ? membersOf(n) : [n]) ?? [];
const parameterNames = (list: Node | undefined) => list?.namedChildren.filter(p => p.type === "parameter").map(p => identifier(field(p, "name")!)) ?? [];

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
  const unread = (name: string) =>
    raw.push({ source: rel, file: rel, relation: "extends", csharpClass: { key: "", name, unread: true, partial: false, members: [] } });
  // The parser may not see every class in a file it cannot read, so each name the text gives a class is unread.
  if (root.hasError) {
    for (const [, name] of root.text.matchAll(/\bclass\s+@?([^\s<:{(;,]+)/g)) unread(name);
    return sites;
  }
  const ids = new Map(defs.map(d => [d.startIndex, d.id]));
  const fileNamespace = named(root, "file_scoped_namespace_declaration")?.childForFieldName("name")?.text ?? "";
  const imported = root.descendantsOfType("using_directive");
  const aliases = new Set(imported.filter(n => n.children.some(c => c.type === "=")).map(n => identifier(field(n, "name")!)));
  const staticImports = imported.some(n => n.children.some(c => c.type === "static"));
  for (const decl of root.descendantsOfType("class_declaration")) {
    const space = namespaceOf(decl, fileNamespace);
    const id = ids.get(decl.startIndex);
    const name = identifier(decl.childForFieldName("name")!.text);
    // A nested class, or any class not read here, still names a class that is not read whole.
    if (space === undefined || !id) {
      unread(name);
      continue;
    }
    const key = typeKey(space, name, countArguments(named(decl, "type_parameter_list")));
    const members: Member[] = [];
    const base = classBase(decl, space, aliases);
    const shape = { key, name, base, members, partial: modifiers(decl).includes("partial") };
    raw.push({ source: id, file: rel, relation: "extends", csharpClass: shape });
    // Primary constructor parameters are in scope in every member.
    const primary = parameterNames(named(decl, "parameter_list"));
    for (const member of membersOf(decl.childForFieldName("body"))) {
      const mods = modifiers(member);
      // `private protected` and `internal` reach a derived class in the same assembly, as a same-namespace base nearly always is.
      const inheritable = mods.some(m => m === "public" || m === "protected" || m === "internal");
      if (member.type !== "method_declaration") {
        const name = field(member, "name");
        if (name) members.push({ name: identifier(name), inheritable });
        for (const v of member.type === "field_declaration" || member.type === "event_field_declaration"
          ? member.descendantsOfType("variable_declarator") : []) {
          const binding = field(v, "name");
          if (binding) members.push({ name: identifier(binding), inheritable });
        }
        continue;
      }
      const parameters = member.childForFieldName("parameters")!;
      const fixed = parameters.namedChildren.filter(p => p.type === "parameter");
      const variadic = parameters.children.some(p => p.type === "params");
      // An explicit interface implementation is no member by its simple name, though its calls are read.
      if (!named(member, "explicit_interface_specifier")) members.push({
        name: identifier(member.childForFieldName("name")!.text), id: ids.get(member.startIndex)!,
        required: fixed.filter(p => !p.children.some(c => c.type === "=")).length,
        maximum: variadic ? undefined : fixed.length,
        inheritable, static: mods.includes("static"),
        partial: mods.includes("partial"), body: !!member.childForFieldName("body"),
      });
      if (staticImports || mods.includes("static")) continue;
      // A declaration anywhere in this method makes an otherwise implicit receiver
      // uncertain. Looking past a shadow creates a caller on the wrong method.
      // Query clauses name their range variables without a field, so each bare identifier in one counts.
      const localNames = new Set([...primary, ...member.descendantsOfType([
        "parameter", "variable_declarator", "local_function_statement", "declaration_pattern", "recursive_pattern",
        "declaration_expression", "catch_declaration", "foreach_statement", "implicit_parameter", "tuple_pattern",
        "from_clause", "let_clause", "join_clause", "query_expression", "parenthesized_variable_designation",
      ]).flatMap(binding => binding.type === "tuple_pattern" || binding.type === "parenthesized_variable_designation"
        ? binding.childrenForFieldName("name").map(name => identifier(name.text))
        : binding.type.endsWith("_clause") || binding.type === "query_expression"
          ? binding.namedChildren.filter(n => n.type === "identifier").map(n => identifier(n.text))
          : [identifier(field(binding, "name") ?? field(binding, "left") ?? binding.text)])]);
      const spreadName = field(parameters, "name");
      if (spreadName) localNames.add(identifier(spreadName));
      for (const call of member.descendantsOfType("invocation_expression")) {
        const fn = call.childForFieldName("function");
        if (fn?.type !== "identifier") continue;
        // The receiver is named by its class declaration's node id, which a repeated key cannot confuse.
        sites.set(fn.startIndex, {
          viaMember: true, recvType: localNames.has(identifier(fn.text)) ? undefined : id,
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
  const statics = new Set<string>();
  const unread = new Set<string>();
  for (const { source, file, csharpClass: shape } of edges) {
    if (!shape) continue;
    if (shape.unread) {
      unread.add(shape.name);
      continue;
    }
    const declaration = { ...shape, id: source, folder: file.replace(/[^/\\]*$/, ""), byName: new Map<string, Member[]>() };
    for (const member of shape.members) {
      push(declaration.byName, member.name, member);
      if (member.static) statics.add(member.name);
    }
    byId.set(source, declaration);
    push(byKey, shape.key, declaration);
  }
  return { byId, byKey, statics, unread };
}

/**
 * A key's declarations when they are certainly the whole of one class: a single declaration, or partial
 * parts in one folder, and no class of that name anywhere that the index does not read.
 */
export function wholeClass({ byKey, unread }: CsharpIndex, key: string): Declaration[] | undefined {
  const list = byKey.get(key);
  return list && !unread.has(list[0].name) && (list.length === 1 || list.every(d => d.partial && d.folder === list[0].folder)) ? list : undefined;
}

/**
 * Arguments are counted, not typed: an overload is chosen only when one alone accepts that many.
 * Returns the method's id, undefined when the chain, read whole, settles that no method is called, or
 * null when any class on the chain may hold a part or declaration not read here, so the name lookup decides.
 */
export function csharpMethod(index: CsharpIndex, call: RawEdge): string | null | undefined {
  // A local of that name is what the call invokes.
  if (call.recvType === undefined) return undefined;
  const self = index.byId.get(call.recvType)!;
  const name = identifier(call.name!);
  // The caller's own declaration is its class, even when another project repeats the key.
  let parts: Declaration[] | undefined = self.partial ? wholeClass(index, self.key) : [self];
  if (!parts) return null;
  let declared = index.statics.has(name);
  const visited = new Set<string>();
  for (let own = true; !visited.has(parts[0].key); own = false) {
    visited.add(parts[0].key);
    const all = parts.flatMap(p => p.byName.get(name) ?? []);
    declared ||= all.length > 0;
    // C# passes over inaccessible members and inapplicable methods before preferring the most derived class.
    const found = all.filter(m => own || m.inheritable);
    // A field, property or event of that name is invoked as a delegate, so no method is called.
    if (found.some(m => !m.id)) return undefined;
    const count = call.argCount!;
    const matches = found.filter(m => count >= m.required! && (m.maximum === undefined || count <= m.maximum));
    const bodies = matches.every(m => m.partial) ? matches.filter(m => m.body) : matches;
    // Several that take the count need argument types to choose, which the name lookup decides instead.
    if (matches.length) return bodies.length === 1 ? bodies[0].id : null;
    const bases: Set<string | null | undefined> = new Set(parts.map(p => p.base));
    bases.delete(undefined);
    // At the root, a name the chain never declares is no method here, so an unrelated namesake is not
    // linked. A name declared only for other argument counts, or one a static method has and a
    // `global using static` in another file may import, is left to the name lookup.
    if (!bases.size) return declared ? null : undefined;
    const [base] = bases;
    parts = bases.size === 1 && base ? wholeClass(index, base) : undefined;
    if (!parts) return null;
  }
  return undefined;
}
