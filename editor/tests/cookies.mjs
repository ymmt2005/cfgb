// A browser's cookies for one host, for tests that send requests to the
// editor's Worker: the Cookie header to send, and keep, which stores the
// cookies a response sets and returns its Set-Cookie lines.
export function cookieJar() {
  const jar = new Map();
  return {
    jar,
    header: () => [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    keep(response) {
      const lines = response.headers.getSetCookie();
      for (const line of lines) {
        const [pair, ...attributes] = line.split("; ");
        const name = pair.slice(0, pair.indexOf("="));
        if (attributes.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, pair.slice(name.length + 1));
      }
      return lines;
    },
  };
}
