import type { Node } from "web-tree-sitter";
import type { RawEdge } from "./extract.js";

interface Member {
  name: string;
  id?: string;
  required?: number;
  maximum?: number;
  inheritable?: boolean;
}

export interface CsharpClass {
  key: string;
  base?: string;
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
    else if (n.type !== "declaration_list" && n.type !== "compilation_unit") return undefined;
  }
  return [fileNamespace, ...parts].filter(Boolean).join(".").replace(/\s/g, "");
}

function classBase(declaration: Node, space: string): string | undefined {
  // A class has at most one class base, written first. Only a matching class
  // declaration in the same namespace can supply an inherited instance method here.
  const base = named(declaration, "base_list")?.namedChildren.find(child => !child.isExtra);
  if (base?.type === "identifier") return typeKey(space, identifier(base.text), 0);
  if (base?.type !== "generic_name") return undefined;
  const arity = countArguments(named(base, "type_argument_list"));
  return arity ? typeKey(space, identifier(named(base, "identifier")!.text), arity) : undefined;
}

type Site = Pick<RawEdge, "viaMember" | "recvType" | "argCount">;

/** Collect lexical calls separately from explicit receiver calls, which the tags query also captures. */
export function csharpClasses(
  root: Node, rel: string, defs: ReadonlyArray<{ startIndex: number; id: string }>, raw: RawEdge[],
): Map<number, Site> {
  const sites = new Map<number, Site>();
  if (root.hasError) return sites;
  const ids = new Map(defs.map(d => [d.startIndex, d.id]));
  const fileNamespace = named(root, "file_scoped_namespace_declaration")?.childForFieldName("name")?.text ?? "";
  const imported = root.descendantsOfType("using_directive");
  const aliased = imported.some(n => n.text.includes("="));
  const staticImports = imported.some(n => n.children.some(c => c.type === "static"));
  for (const decl of root.descendantsOfType("class_declaration")) {
    const space = namespaceOf(decl, fileNamespace);
    const id = ids.get(decl.startIndex);
    if (space === undefined || !id) continue;
    const name = decl.childForFieldName("name")!.text;
    const key = typeKey(space, identifier(name), countArguments(named(decl, "type_parameter_list")));
    const members: Member[] = [];
    const base = aliased ? undefined : classBase(decl, space);
    const shape = { key, base, members, partial: modifiers(decl).includes("partial") };
    raw.push({ source: id, file: rel, relation: "extends", csharpClass: shape });
    // Primary constructor parameters are in scope in every member.
    const primary = parameterNames(named(decl, "parameter_list"));
    for (const member of membersOf(decl.childForFieldName("body"))) {
      if (member.type !== "method_declaration") {
        const name = field(member, "name");
        if (name) members.push({ name: identifier(name) });
        for (const v of member.type === "field_declaration" || member.type === "event_field_declaration"
          ? member.descendantsOfType("variable_declarator") : []) {
          const binding = field(v, "name");
          if (binding) members.push({ name: identifier(binding) });
        }
        continue;
      }
      const name = member.childForFieldName("name")!.text;
      const mods = modifiers(member);
      const ordinary = !named(member, "explicit_interface_specifier");
      const parameters = member.childForFieldName("parameters")!;
      const fixed = parameters.namedChildren.filter(p => p.type === "parameter");
      const variadic = parameters.children.some(p => p.type === "params");
      members.push({
        name: identifier(name), id: ordinary ? ids.get(member.startIndex) : undefined,
        required: fixed.filter(p => !p.children.some(c => c.type === "=")).length,
        maximum: variadic ? undefined : fixed.length,
        inheritable: mods.includes("public") || (mods.includes("protected") && !mods.includes("private")),
      });
      if (staticImports || mods.includes("static")) continue;
      // A declaration anywhere in this method makes an otherwise implicit receiver
      // uncertain. Looking past a shadow creates a caller on the wrong method.
      // Query clauses name their range variables without a field, so each bare identifier in one counts.
      const localNames = new Set([...primary, ...member.descendantsOfType([
        "parameter", "variable_declarator", "local_function_statement", "declaration_pattern", "recursive_pattern",
        "declaration_expression", "catch_declaration", "foreach_statement", "implicit_parameter", "tuple_pattern",
        "from_clause", "let_clause", "join_clause", "query_expression",
      ]).flatMap(binding => binding.type === "tuple_pattern"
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

type Declaration = CsharpClass & { id: string; folder: string };
type CsharpIndex = ReturnType<typeof indexCsharpClasses>;

export function indexCsharpClasses(edges: RawEdge[]) {
  const byId = new Map<string, Declaration>();
  const byKey = new Map<string, Declaration[]>();
  for (const { source, file, csharpClass: shape } of edges) {
    if (!shape) continue;
    const declaration = { ...shape, id: source, folder: file.replace(/[^/\\]*$/, "") };
    byId.set(source, declaration);
    const list = byKey.get(shape.key);
    if (list) list.push(declaration);
    else byKey.set(shape.key, [declaration]);
  }
  return { byId, byKey };
}

/** A key's declarations when they are certainly one class: a single declaration, or partial parts in one folder. */
export function wholeClass({ byKey }: CsharpIndex, key: string): Declaration[] | undefined {
  const list = byKey.get(key);
  return list && (list.length === 1 || list.every(d => d.partial && d.folder === list[0].folder)) ? list : undefined;
}

/** Arguments are counted, not typed: an overload is chosen only when one alone accepts that many. */
export function csharpMethod(index: CsharpIndex, call: RawEdge): string | undefined {
  const self = index.byId.get(call.recvType!);
  if (!self) return undefined;
  const name = identifier(call.name!);
  // The caller's own declaration is its class, even when another project repeats the key. Partial
  // parts in other folders may be another project's class, so then only this folder's parts are read.
  const whole = self.partial ? wholeClass(index, self.key) : [self];
  let parts: Declaration[] | undefined = whole ?? index.byKey.get(self.key)!.filter(d => d.partial && d.folder === self.folder);
  let walk = !!whole;
  const visited = new Set<string>();
  for (let own = true; parts && !visited.has(parts[0].key); own = false) {
    visited.add(parts[0].key);
    const found = parts.flatMap(p => p.members).filter(m => m.name === name);
    if (found.length) {
      if (found.some(m => !m.id)) return undefined;
      const count = call.argCount!;
      const matches = found.filter(m => count >= m.required! && (m.maximum === undefined || count <= m.maximum));
      return matches.length === 1 && (own || matches[0].inheritable) ? matches[0].id : undefined;
    }
    const bases: Set<string | undefined> = new Set(parts.map(p => p.base));
    bases.delete(undefined);
    parts = walk && bases.size === 1 ? wholeClass(index, [...bases][0]!) : undefined;
    walk = true;
  }
  return undefined;
}
