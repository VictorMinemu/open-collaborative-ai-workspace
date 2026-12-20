// No imports, callbacks, file names or network operations. The parent supplies a fixed
// limits object and a private pipe. The first two bytes count validated selection ordinals.
const fail = () => {
  throw new Error("Unsupported input");
};
const caps = JSON.parse(process.argv[2]);
const isObject = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const allowed = (obj, keys) => isObject(obj) && Object.keys(obj).every((k) => keys.includes(k));

// Decode each string as a token, rejecting duplicate (including escaped) keys before
// constructing objects. No arbitrarily deep JSON.parse or recursive reviver.
function decode(text) {
  let i = 0,
    bytes = 0,
    tokens = 0;
  const white = () => {
    while (i < text.length && " \t\r\n".includes(text[i])) i++;
  };
  function string() {
    if (text[i] !== '"') fail();
    const start = i++;
    while (i < text.length && text[i] !== '"') {
      if (i - start > caps.stringBytes * 6 + 1) fail();
      if (text[i] === "\\") i++;
      i++;
    }
    if (text[i++] !== '"') fail();
    const s = JSON.parse(text.slice(start, i));
    if (!s.isWellFormed()) fail();
    const n = Buffer.byteLength(s);
    bytes += n;
    if (n > caps.stringBytes || bytes > caps.decodedBytes) fail();
    return s;
  }
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  function value(depth, record) {
    white();
    if (++tokens > caps.records * caps.fields * 3) fail();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === "{" || ch === "[") {
      if (depth > caps.depth) fail();
      const array = ch === "[";
      const close = array ? "]" : "}";
      i++;
      white();
      const obj = array ? [] : Object.create(null);
      let n = 0;
      if (text[i] !== close) {
        for (;;) {
          if (array) {
            if (++n > caps.records) fail();
            obj.push(value(depth + 1, depth === 2 ? { n: 0 } : record));
          } else {
            if (++n > caps.fields || (record && ++record.n > caps.fields)) fail();
            const key = string();
            if (Object.hasOwn(obj, key) || ["__proto__", "prototype", "constructor"].includes(key)) fail();
            white();
            if (text[i++] !== ":") fail();
            obj[key] = value(depth + 1, record);
          }
          white();
          if (text[i] !== ",") break;
          i++;
          white();
        }
      }
      if (text[i++] !== close) fail();
      return obj;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    number.lastIndex = i;
    const token = number.exec(text)?.[0];
    if (!token || token.length > 32 || !Number.isFinite(Number(token))) fail();
    i += token.length;
    return Number(token);
  }
  const root = value(1, null);
  white();
  if (i !== text.length) fail();
  return root;
}

function originOf(raw) {
  if (typeof raw !== "string" || raw.length > 320 || /[\p{Cc}\p{Cf}\s%\\@?#*\u3002\uff0e\uff61]/u.test(raw))
    return null;
  if (!/^https:\/\/[^/:]+(?::[1-9][0-9]{0,4})?\/?$/iu.test(raw) || !URL.canParse(raw)) return null;
  const u = new URL(raw.normalize("NFC"));
  const labels = u.hostname.split(".");
  if (
    labels.length < 2 ||
    u.hostname.length > 253 ||
    /^\d+$/.test(labels.at(-1)) ||
    labels.some((s) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
    u.username ||
    u.password ||
    u.protocol !== "https:" ||
    u.pathname !== "/"
  )
    return null;
  return u.origin;
}

const itemFields = [
  "id",
  "organizationId",
  "folderId",
  "type",
  "reprompt",
  "name",
  "notes",
  "favorite",
  "login",
  "fields",
  "collectionIds",
  "revisionDate",
  "creationDate",
  "deletedDate",
  "passwordHistory",
];
const loginFields = [
  "uris",
  "username",
  "password",
  "totp",
  "fido2Credentials",
  "passwordRevisionDate",
  "autofillOnPageLoad",
];
const absent = (arr) => arr == null || (Array.isArray(arr) && arr.length === 0);
function entry(item, ordinal, chosen) {
  if (!isObject(item) || item.organizationId != null || !absent(item.collectionIds)) fail();
  const skip = (reason) => ({ ordinal, reason });
  if (
    item.type !== 1 ||
    !allowed(item, itemFields) ||
    item.deletedDate != null ||
    !absent(item.fields) ||
    !absent(item.passwordHistory) ||
    !allowed(item.login, loginFields)
  )
    return skip("unsupported");
  const login = item.login;
  if (login.totp != null || !absent(login.fido2Credentials)) return skip("factor");
  if (
    !Array.isArray(login.uris) ||
    login.uris.length !== 1 ||
    !allowed(login.uris[0], ["uri", "match", "uriChecksum"])
  )
    return skip("origin");
  const { uri, match } = login.uris[0];
  if (match != null && match !== 3) return skip("origin");
  const origin = originOf(uri);
  if (!origin) return skip("origin");
  const { username, password } = login;
  if (
    typeof username !== "string" ||
    !username ||
    username.length > 512 ||
    username.trim() !== username ||
    /[\p{Cc}\p{Cf}]/u.test(username) ||
    typeof password !== "string" ||
    !password ||
    password.length > 4096 ||
    password.includes("\0")
  )
    return skip("incomplete");
  return chosen ? { ordinal, origin, username, password } : { ordinal, origin };
}

async function run() {
  const chunks = [];
  let n = 0;
  for await (const chunk of process.stdin) {
    n += chunk.length;
    if (n > caps.inputBytes + 2 + 2 * caps.selected) fail();
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  const count = data.readUInt16BE();
  const offset = 2 + 2 * count;
  if (count > caps.selected || n <= offset || n - offset > caps.inputBytes) fail();
  const selected = new Set();
  for (let k = 0; k < count; k++) selected.add(data.readUInt16BE(2 + 2 * k));
  if (count !== selected.size) fail();
  const doc = decode(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(offset)),
  );
  data.fill(0);
  if (
    !allowed(doc, ["encrypted", "folders", "items"]) ||
    doc.encrypted !== false ||
    !Array.isArray(doc.items) ||
    (doc.folders !== undefined &&
      (!Array.isArray(doc.folders) || doc.folders.some((f) => !allowed(f, ["id", "name"]))))
  )
    fail();
  const rows = doc.items.map((item, i) => entry(item, i + 1, selected.has(i + 1)));
  const output = count ? rows.filter((r) => selected.has(r.ordinal)) : rows;
  if (count && (output.length !== count || output.some((r) => "reason" in r))) fail();
  const result = JSON.stringify(output);
  if (Buffer.byteLength(result) > (count ? caps.confirmationBytes : caps.previewBytes)) fail();
  process.stdout.write(result);
}
run().catch(() => {
  process.exitCode = 1;
});
