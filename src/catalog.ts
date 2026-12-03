import { renderOverview } from "./overview.ts";
export const locales = ["en", "zh-TW", "zh-CN"] as const;
export interface Food {
  id: string;
  names: Record<typeof locales[number], string>;
  category: string;
}
export interface Receipt {
  id: string;
  file: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  originalSha256: string;
  originalWidth: number;
  originalHeight: number;
  creation: string;
  license: string;
  processing: string;
  privateBaseline?: boolean;
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer),
    ),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
}

/** Convert a verified asset for a generated offline preview outside Git. */
export function offlineImageUrl(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes], { type: "image/webp" }));
  });
}
export interface ArtworkSelection {
  id: string;
  importLicense: string;
  png: string;
  pngSha256: string;
}

export interface ArtworkReview {
  id: string;
  file: string;
  sha256: string;
  selection: string;
  license: string;
  visualReview: string;
  reason: string;
  metadataReview: string;
}

export interface SupplementalArtwork {
  food: Food;
  receipt: Receipt;
  selected: ArtworkSelection;
  review: ArtworkReview;
}

export async function supplementalArtwork(): Promise<SupplementalArtwork[]> {
  const approval = JSON.parse(await Deno.readTextFile("artwork/approval.json"));
  const input = await Deno.readFile("artwork/orchard.json");
  if (await sha256(input) !== approval.orchardSha256) {
    throw Error("Supplemental artwork differs from approved bytes");
  }
  const pack = JSON.parse(new TextDecoder().decode(input));
  if (pack.schemaVersion !== 1 || !Array.isArray(pack.assets)) {
    throw Error("Invalid supplemental artwork format");
  }
  for (const { food, receipt, selected, review } of pack.assets) {
    if (
      typeof food?.id !== "string" || !/^[a-z][a-z0-9]*$/.test(food.id) ||
      receipt?.id !== food.id || selected?.id !== food.id ||
      review?.id !== food.id || receipt.privateBaseline !== false ||
      receipt.file !== `assets/webp/${food.id}.webp` ||
      selected.png !== `assets/png/${food.id}.png` ||
      review.file !== receipt.file || review.sha256 !== receipt.sha256
    ) throw Error("Invalid supplemental artwork record");
  }
  return pack.assets;
}

export async function outputs(
  includeGallery = false,
) {
  const foods: Food[] = JSON.parse(await Deno.readTextFile("foods.json"));
  const receipts: Receipt[] =
    JSON.parse(await Deno.readTextFile("provenance.json")).assets;
  for (const entry of await supplementalArtwork()) {
    foods.push(entry.food);
    receipts.push(entry.receipt);
  }
  const ids = new Set(foods.map((f) => f.id));
  if (
    !foods.length || ids.size !== foods.length ||
    receipts.length !== foods.length ||
    new Set(receipts.map((r) => r.id)).size !== receipts.length
  ) throw Error("Duplicate or missing catalog records");
  const expected = foods.map((f) => `${f.id}.webp`).sort();
  const actual = [];
  for await (const e of Deno.readDir("assets/webp")) {
    if (!e.isFile) throw Error(`Unexpected asset directory: ${e.name}`);
    actual.push(e.name);
  }
  if (JSON.stringify(expected) !== JSON.stringify(actual.sort())) {
    throw Error("Asset files differ from the catalog");
  }
  const embedded: (Food & Receipt & { data: string })[] = [];
  const catalog = [];
  for (const food of foods) {
    if (
      !/^[a-z][a-z0-9]*$/.test(food.id) ||
      !["meals", "grains", "vegetables", "protein", "snacks", "fruit"].includes(
        food.category,
      ) ||
      locales.some((l) => !food.names[l]?.trim())
    ) throw Error(`Invalid food: ${food.id}`);
    const receipt = receipts.find((r) => r.id === food.id);
    if (!receipt || receipt.file !== `assets/webp/${food.id}.webp`) {
      throw Error(`Missing receipt: ${food.id}`);
    }
    const bytes = await Deno.readFile(receipt.file);
    if (
      bytes.length !== receipt.bytes || await sha256(bytes) !== receipt.sha256
    ) throw Error(`Asset changed without receipt: ${food.id}`);
    if (
      new TextDecoder().decode(bytes.subarray(0, 4)) !== "RIFF" ||
      new TextDecoder().decode(bytes.subarray(8, 12)) !== "WEBP"
    ) throw Error(`Invalid WebP: ${food.id}`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let dimensionsVerified = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const tag = new TextDecoder().decode(bytes.subarray(offset, offset + 4));
      const size = view.getUint32(offset + 4, true);
      if (offset + 8 + size > bytes.length) {
        throw Error(`Truncated WebP: ${food.id}`);
      }
      if (["EXIF", "XMP "].includes(tag)) {
        throw Error(`Review private image metadata before import: ${food.id}`);
      }
      if (tag === "VP8X" && size >= 10) {
        const at = offset + 8;
        const width = 1 + bytes[at + 4] + (bytes[at + 5] << 8) +
          (bytes[at + 6] << 16);
        const height = 1 + bytes[at + 7] + (bytes[at + 8] << 8) +
          (bytes[at + 9] << 16);
        if (
          width !== receipt.width || height !== receipt.height ||
          !(bytes[at] & 16)
        ) {
          throw Error(
            `Dimensions or alpha flag differ from receipt: ${food.id}`,
          );
        }
        dimensionsVerified = true;
      }
      offset += 8 + size + (size % 2);
    }
    if (!dimensionsVerified) {
      throw Error(`Expected alpha WebP with VP8X header: ${food.id}`);
    }
    const row = { ...food, ...receipt };
    catalog.push(row);
    if (includeGallery) {
      embedded.push({ ...row, data: await offlineImageUrl(bytes) });
    }
  }
  let html = "";
  if (includeGallery) {
    const script = await Deno.readTextFile("src/gallery.js");
    html = (await Deno.readTextFile("src/gallery.html"))
      .replace(
        "/*__FOODS__*/",
        () =>
          `const foods = ${
            JSON.stringify(embedded).replaceAll("<", "\\u003c")
          };`,
      )
      .replace("/*__SCRIPT__*/", () => script);
  }
  return {
    catalog: JSON.stringify(
      { schemaVersion: 1, version: "0.1.0", assets: catalog },
      null,
      2,
    ) + "\n",
    overview: renderOverview(catalog.map((food) => ({
      ...food,
      data: `../${food.file}`,
    }))),
    html,
  };
}
