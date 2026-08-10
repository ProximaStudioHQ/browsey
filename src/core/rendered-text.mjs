export function renderedTextLiteralExpression(literal) {
  return `document.body !== null && document.body.innerText.includes(${dataLiteral(literal)})`;
}

export function renderedTextNormalizedExpression(expected) {
  const value = dataLiteral(expected);
  return "(() => {" +
    "const normalize=(value)=>String(value).toLowerCase().replace(/\\s+/g,' ').trim();" +
    `return document.body!==null&&normalize(document.body.innerText).includes(normalize(${value}));` +
    "})()";
}

function dataLiteral(value) {
  return JSON.stringify(String(value))
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}
