/** Calls onLine for every line of a byte stream. Only \n ends a line (readline also splits on U+2028, U+2029 and \r). */
export function readLines(stream, onLine) {
  let parts = [];
  stream.on('data', chunk => {
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let i; (i = rest.indexOf(10)) >= 0; rest = rest.subarray(i + 1)) {
      const line = Buffer.concat([...parts, rest.subarray(0, i)]).toString('utf8');
      parts = [];
      if (line.trim()) onLine(line);
    }
    if (rest.length) parts.push(rest);
  });
}
