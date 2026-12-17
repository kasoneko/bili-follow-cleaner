import { readFileSync, writeFileSync } from "node:fs";
import { requestInPage } from "../extension/bilibili.mjs";

const buildDir = new URL("../dist/build/", import.meta.url);
writeFileSync(new URL("request-in-page.js", buildDir), requestInPage.toString());

const iconSizes = [16, 32, 48, 128];
const icons = iconSizes.map(size => readFileSync(new URL(
  "../extension/icons/icon" + size + ".png", import.meta.url
)));
const directory = Buffer.alloc(6 + 16 * icons.length);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(icons.length, 4);
let imageOffset = directory.length;
icons.forEach((icon, index) => {
  const entry = 6 + 16 * index;
  directory[entry] = directory[entry + 1] = iconSizes[index];
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(icon.length, entry + 8);
  directory.writeUInt32LE(imageOffset, entry + 12);
  imageOffset += icon.length;
});
writeFileSync(new URL("app.ico", buildDir), Buffer.concat([directory, ...icons]));
