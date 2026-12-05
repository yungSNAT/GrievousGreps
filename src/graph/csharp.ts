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

const named = (node: Node, kind: string) => node.namedChildren.find(child => child?.type === kind);
const modifiers = (node: Node) => node.namedChildren.filter(child => child?.type === "modifier").map(child => child!.text);
const field = (node: Node, name: string) => node.childForFieldName(name)?.text;
const typeKey = (space: string, name: string, arity: number) => `${space}.${name}\`${arity}`;
const identifier = (name: string) => name.replace(/^@/, "");
const countArguments = (list: Node | null | undefined) => list?.namedChildren.filter(n => n && !n.isExtra).length ?? 0;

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
  const base = named(declaration, "base_list")?.namedChild(0);
  if (base?.type === "identifier") return typeKey(space, identifier(base.text), 0);
  if (base?.type !== "generic_name") return undefined;
  const name = named(base, "identifier");
  const args = named(base, "type_argument_list");
  return name && args ? typeKey(space, identifier(name.text), countArguments(args)) : undefined;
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
  const aliased = imported.some(n => n?.text.includes("="));
  const staticImports = imported.some(n => n?.children.some(c => c?.type === "static"));
  for (const decl of root.descendantsOfType("class_declaration")) {
    if (!decl) continue;
    const space = namespaceOf(decl, fileNamespace);
    const name = field(decl, "name");
    const id = ids.get(decl.startIndex);
    if (space === undefined || !name || !id) continue;
    const key = typeKey(space, identifier(name), countArguments(named(decl, "type_parameter_list")));
    const members: Member[] = [];
    const base = aliased ? undefined : classBase(decl, space);
    const shape = { key, base, members, partial: modifiers(decl).includes("partial") };
    raw.push({ source: id, file: rel, relation: "extends", csharpClass: shape });
    for (const member of decl.childForFieldName("body")?.namedChildren ?? []) {
      if (!member) continue;
      const name = field(member, "name");
      if (member.type !== "method_declaration") {
        if (name) members.push({ name: identifier(name) });
        for (const v of member.type === "field_declaration" || member.type === "event_field_declaration"
          ? member.descendantsOfType("variable_declarator") : []) {
          const binding = v && field(v, "name");
          if (binding) members.push({ name: identifier(binding) });
        }
        continue;
      }
      if (!name) continue;
      const mods = modifiers(member);
      const ordinary = !named(member, "explicit_interface_specifier") && !named(member, "type_parameter_list");
      const parameters = member.childForFieldName("parameters");
      const fixed = parameters?.namedChildren.filter(p => p?.type === "parameter") ?? [];
      const variadic = parameters?.children.some(p => p?.type === "params");
      members.push({
        name: identifier(name), id: ordinary ? ids.get(member.startIndex) : undefined,
        required: fixed.filter(p => !p!.children.some(c => c?.type === "=")).length,
        maximum: variadic ? undefined : fixed.length,
        inheritable: mods.includes("public") || (mods.includes("protected") && !mods.includes("private")),
      });
      if (!base || staticImports || mods.includes("static")) continue;
      // A declaration anywhere in this method makes an otherwise implicit receiver
      // uncertain. Looking past a shadow creates a caller on the wrong method.
      const localNames = new Set(member.descendantsOfType([
        "parameter", "variable_declarator", "local_function_statement", "declaration_pattern",
        "declaration_expression", "catch_declaration", "foreach_statement", "implicit_parameter",
      ]).map(n => n && identifier(field(n, "name") ?? field(n, "left") ?? n.text)));
      const spreadName = parameters && field(parameters, "name");
      if (spreadName) localNames.add(identifier(spreadName));
      for (const call of member.descendantsOfType("invocation_expression")) {
        const fn = call?.childForFieldName("function");
        if (fn?.type !== "identifier") continue;
        sites.set(fn.startIndex, {
          viaMember: true, recvType: localNames.has(identifier(fn.text)) ? undefined : key,
          argCount: countArguments(call!.childForFieldName("arguments")),
        });
      }
    }
  }
  return sites;
}

export function indexCsharpClasses(edges: RawEdge[]) {
  const types = new Map<string, (CsharpClass & { id: string }) | null>();
  for (const { source, csharpClass: shape } of edges) {
    if (shape) types.set(shape.key, shape.partial || types.has(shape.key) ? null : { ...shape, id: source });
  }
  return types;
}

export function csharpMethod(classes: ReturnType<typeof indexCsharpClasses>, call: RawEdge): string | undefined {
  const visited = new Set<string>();
  for (let key = call.recvType; key && !visited.has(key);) {
    visited.add(key);
    const type = classes.get(key);
    if (!type) break;
    const found = type.members.filter(m => m.name === identifier(call.name!));
    if (found.length) {
      if (found.some(m => !m.id)) return undefined;
      const count = call.argCount!;
      const matches = found.filter(m => count >= m.required! && (m.maximum === undefined || count <= m.maximum));
      const only = matches[0];
      return matches.length === 1 && (key === call.recvType || only?.inheritable) ? only?.id : undefined;
    }
    key = type.base;
  }
  return undefined;
}
