const COUNTEREXAMPLE = /[❌🚫⛔]|\b(?:before|deprecated|old|legacy|previously|wrong|incorrect|bad|avoid|don['’]t|do not|never|removed|no longer)\b/iu;
const COMMENT = { js: /(?:^|\s)\/[/*]|^\s*\*/, py: /(?:^|\s)#/ };

// A long sentence above an example is about something else more often than about the example.
const isLabel = (intro) => intro.length <= 60 || /^#|:\W*$/.test(intro);

// Documents show old code on purpose in migration notes and "don't do this" examples.
export function isCounterexample({ code, extension, intro, title }, line) {
  const pattern = extension === "py" ? COMMENT.py : COMMENT.js;
  const lines = code.split("\n").slice(0, line + 1).reverse();
  // Shiki, which many documentation sites use, marks a removed line like this.
  if (lines[0].includes("[!code --]")) return true;
  const comment = lines.find((text) => pattern.test(text)) ?? "";
  return [comment, isLabel(intro) ? intro : "", title].some((text) => COUNTEREXAMPLE.test(text));
}

export function shorten(code) {
  const line = code.replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}
