/* eslint-disable no-console */
import { readFile, writeFile } from "fs";
import { defaultTreeAdapter, parse, serialize } from "parse5";

import { bridge as bridgeMeta } from "../data/meta";

import type { DefaultTreeAdapterTypes } from "parse5";

// Nuxt's SPA build gives every route the same metadata. Only replace tags already in the generated pages.
const filePaths = ["./dist/index.html", "./dist/bridge/index.html", "./dist/bridge/withdraw/index.html"];

function updateBridgeMetaTags(parent: DefaultTreeAdapterTypes.ParentNode) {
  for (const node of parent.childNodes) {
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    if (node.tagName === "title") {
      node.childNodes = [];
      defaultTreeAdapter.insertText(node, bridgeMeta.title);
    } else if (node.tagName === "meta") {
      const name = node.attrs.find((attr) => attr.name === "name")?.value;
      const property = node.attrs.find((attr) => attr.name === "property")?.value;
      const isTitle = name === "apple-mobile-web-app-title" || property === "og:title" || property === "og:site_name";
      const isDescription = name === "description" || property === "og:description";
      if (!isTitle && !isDescription) continue;

      const value = isDescription ? bridgeMeta.description : bridgeMeta.title;
      const content = node.attrs.find((attr) => attr.name === "content");
      if (content) content.value = value;
      else node.attrs.push({ name: "content", value });
    } else {
      updateBridgeMetaTags(node);
    }
  }
}

filePaths.forEach((filePath) => {
  readFile(filePath, "utf8", function (err, data) {
    if (err) {
      return console.log(err);
    }
    const document = parse(data);
    updateBridgeMetaTags(document);
    writeFile(filePath, serialize(document), "utf8", function (err) {
      if (err) return console.log(err);
    });
  });
});
