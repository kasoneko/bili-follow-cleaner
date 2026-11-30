const keyOrder = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13
];

const shifts = [
  [7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]
];
const constants = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)
);

// Bilibili's WBI query checksum uses MD5. Web Crypto does not expose MD5.
function md5(text) {
  const input = new TextEncoder().encode(text);
  const padded = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(input.length) * 8n, true);

  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let block = 0; block < padded.length; block += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      let mix, word;
      switch (round) {
        case 0: mix = (b & c) | (~b & d); word = i; break;
        case 1: mix = (d & b) | (~d & c); word = (5 * i + 1) % 16; break;
        case 2: mix = b ^ c ^ d; word = (3 * i + 5) % 16; break;
        case 3: mix = c ^ (b | ~d); word = (7 * i) % 16; break;
      }
      const sum = (a + mix + constants[i] + view.getUint32(block + word * 4, true)) | 0;
      const shift = shifts[round][i % 4];
      [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
    }
    const updated = [a, b, c, d];
    for (let i = 0; i < state.length; i++) state[i] = (state[i] + updated[i]) | 0;
  }

  const digest = new Uint8Array(16);
  const output = new DataView(digest.buffer);
  state.forEach((value, index) => output.setUint32(index * 4, value, true));
  return [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
}

export function signQuery(params, images, epochSeconds = Math.floor(Date.now() / 1000)) {
  const imageKey = /\/([a-f0-9]{32})\.png(?:\?|$)/i.exec(images?.img_url ?? "")?.[1];
  const subKey = /\/([a-f0-9]{32})\.png(?:\?|$)/i.exec(images?.sub_url ?? "")?.[1];
  if (!imageKey || !subKey) return params;

  const rawKey = imageKey + subKey;
  const key = keyOrder.map(index => rawKey[index]).join("");
  const signed = { ...params, wts: Math.round(epochSeconds) };
  const query = Object.keys(signed).sort().map(name => {
    const value = String(signed[name]).replace(/[!'()*]/g, "");
    return encodeURIComponent(name) + "=" + encodeURIComponent(value);
  }).join("&");
  signed.w_rid = md5(query + key);
  return signed;
}
