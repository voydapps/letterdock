// The only way CSS goes back into a message: every printed style sheet and style attribute comes from here.
import * as csstree from 'css-tree';

/** `(width < 600px)` means the same as `(600px > width)`: the second form needs no "<". */
function turnRange(n: csstree.FeatureRange): void {
  const turn = (c: string) => c.replace('<', '>');
  if (!n.leftComparison.includes('<') && !n.rightComparison?.includes('<')) return;
  // In a range with two signs both point the same way (another mix is not valid CSS).
  if (n.right && n.rightComparison) {
    if (!n.leftComparison.includes('<') || !n.rightComparison.includes('<')) return;
    [n.left, n.right] = [n.right, n.left];
    [n.leftComparison, n.rightComparison] = [turn(n.rightComparison), turn(n.leftComparison)];
  } else {
    [n.left, n.middle] = [n.middle, n.left];
    n.leftComparison = turn(n.leftComparison);
  }
}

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
  csstree.walk(ast, (node) => {
    if (node.type === 'FeatureRange') turnRange(node);
  });
  // An escaped pair ("\\", "\<") is taken as a whole, so its backslash is never mistaken for the start of ours.
  return csstree.generate(ast).replace(/\\<|\\[^<]|</g, (m) => (m === '<' || m === '\\<' ? '\\3c ' : m));
}

/**
 * The text of a sender's <style> element, printed again before the sanitizer looks at it. The sanitizer removes a whole
 * style element that holds something like a tag, and Word and Outlook put every style sheet between <!-- and -->.
 * Comments are gone after this, a "<" in a text is an escape. null = not readable.
 */
export function cleanSheetText(css: string): string | null {
  if (!css.includes('<')) return css;
  try {
    return printCss(csstree.parse(css, { context: 'stylesheet' }));
  } catch {
    return null;
  }
}
