// The only way CSS goes back into a message: every printed style sheet and style attribute comes from here.
import * as csstree from 'css-tree';

/**
 * Prints CSS that can never contain a "<". css-tree reads an escape such as "\3c" and prints the real character;
 * inside a <style> element that could end the element ("</style>") and turn the rest into HTML. As the escape
 * `\3c ` it means the same to CSS and nothing to HTML. The <!-- and --> that old mail programs put around a style
 * sheet have no meaning in CSS and are left out (escaped, they would break the first rule).
 */
export function printCss(ast: csstree.CssNode): string {
  if (ast.type === 'StyleSheet') {
    ast.children.forEach((node, item, list) => {
      if (node.type === 'CDO' || node.type === 'CDC') list.remove(item);
    });
  }
  // An escaped pair ("\\", "\<") is taken as a whole, so its backslash is never mistaken for the start of ours.
  return csstree.generate(ast).replace(/\\<|\\[^<]|</g, (m) => (m === '<' || m === '\\<' ? '\\3c ' : m));
}
