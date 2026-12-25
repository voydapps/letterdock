// The worker of PDF.js, and one thing more: PDF.js leaves out pictures that are too large and only writes a warning.
// The page has to know, or the user would see white paper without a word.
import './takeAway'; // (always first)
import './bigJpeg'; // (before PDF.js)
import { LEFT_OUT } from './leftOut';
import 'pdfjs-dist/build/pdf.worker.min.mjs';

console.warn = (m: unknown) => {
  if (String(m).includes('Image exceeded maximum allowed size')) postMessage(LEFT_OUT);
};
