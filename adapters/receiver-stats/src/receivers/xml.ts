// A small, strict-enough XML reader for nginx-rtmp's /stat page. It handles
// what that page contains (elements, text, empty elements, processing
// instructions, comments, CDATA, the five named entities and numeric
// references) and rejects anything unbalanced. No DTDs, no external entities.
import { PayloadError } from "./types.js";

export interface XmlElement {
  name: string;
  children: XmlElement[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(parseInt(body.slice(1), 10));
    return ENTITIES[body] ?? whole;
  });
}

/** Parse a document and return its root element. */
export function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: "#document", children: [], text: "" };
  const stack: XmlElement[] = [root];
  let i = 0;
  const n = source.length;
  if (n > 8 * 1024 * 1024) throw new PayloadError("XML document too large");
  while (i < n) {
    const lt = source.indexOf("<", i);
    const top = stack[stack.length - 1]!;
    if (lt === -1) {
      top.text += decode(source.slice(i));
      break;
    }
    if (lt > i) top.text += decode(source.slice(i, lt));
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end === -1) throw new PayloadError("unterminated processing instruction");
      i = end + 2;
    } else if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) throw new PayloadError("unterminated comment");
      i = end + 3;
    } else if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end === -1) throw new PayloadError("unterminated CDATA");
      top.text += source.slice(lt + 9, end);
      i = end + 3;
    } else if (source.startsWith("<!", lt)) {
      throw new PayloadError("DTDs are not accepted");
    } else if (source.startsWith("</", lt)) {
      const end = source.indexOf(">", lt);
      if (end === -1) throw new PayloadError("unterminated end tag");
      const name = source.slice(lt + 2, end).trim();
      if (stack.length < 2 || top.name !== name) throw new PayloadError(`unexpected </${name}>`);
      stack.pop();
      i = end + 1;
    } else {
      const end = source.indexOf(">", lt);
      if (end === -1) throw new PayloadError("unterminated tag");
      let body = source.slice(lt + 1, end);
      const empty = body.endsWith("/");
      if (empty) body = body.slice(0, -1);
      const name = body.trim().split(/\s+/, 1)[0] ?? "";
      if (!/^[A-Za-z_][\w.-]*$/.test(name)) throw new PayloadError(`bad tag name ${JSON.stringify(name)}`);
      const element: XmlElement = { name, children: [], text: "" };
      top.children.push(element);
      if (!empty) stack.push(element);
      i = end + 1;
    }
  }
  if (stack.length !== 1) throw new PayloadError(`unclosed <${stack[stack.length - 1]!.name}>`);
  const elements = root.children;
  if (elements.length !== 1) throw new PayloadError("expected exactly one root element");
  return elements[0]!;
}

export function child(element: XmlElement | undefined, name: string): XmlElement | undefined {
  return element?.children.find((item) => item.name === name);
}

export function children(element: XmlElement | undefined, name: string): XmlElement[] {
  return element ? element.children.filter((item) => item.name === name) : [];
}

export function textOf(element: XmlElement | undefined, name: string): string | undefined {
  const found = child(element, name);
  return found === undefined ? undefined : found.text.trim();
}
