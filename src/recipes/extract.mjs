import { validateExtractionNode } from "./schema.mjs";

const PAGE_MAP_ITEM_LIMIT = 1_000;
const PAGE_MAP_STRING_LIMIT = 16_384;

/** @param {{ node?: object, page_map?: object }} [options] */
export function extractPageMap({ node, page_map: pageMap } = {}) {
  const checkedNode = validateExtractionNode(node);
  if (!checkedNode.ok) {
    return failed(
      [],
      "invalid_extraction",
      "Extraction node is invalid.",
      { errors: checkedNode.errors },
    );
  }

  const checkedMap = readPageMap(pageMap, checkedNode.value.collection);
  if (!checkedMap.ok) {
    return failed(
      [],
      "invalid_page_map",
      "Page map is not a bounded public observation.",
    );
  }

  const extraction = checkedNode.value;
  const map = checkedMap.value;
  const proofs = [];
  const completeness = proveCompleteness(extraction, map);
  proofs.push(completeness);
  if (!completeness.ok) {
    return failed(
      proofs,
      "incomplete_observation",
      "The page observation was incomplete.",
      completeness.details,
    );
  }

  const projected = map.items
    .filter((item) => item.visible !== false)
    .filter((item) => matches(item, extraction.match))
    .map((item) => project(item, extraction.project));

  const cardinality = {
    kind: "cardinality",
    ok: (
      projected.length >= extraction.proof.min_items &&
      projected.length <= extraction.proof.max_items
    ),
    details: {
      observed_items: projected.length,
      min_items: extraction.proof.min_items,
      max_items: extraction.proof.max_items,
    },
  };
  proofs.push(cardinality);
  if (!cardinality.ok) {
    return failed(
      proofs,
      "cardinality_mismatch",
      "The extraction cardinality proof failed.",
      cardinality.details,
    );
  }

  if (Array.isArray(extraction.proof.unique_by)) {
    const uniqueness = proveUniqueness(projected, extraction.proof.unique_by);
    proofs.push(uniqueness);
    if (!uniqueness.ok) {
      return failed(
        proofs,
        "uniqueness_mismatch",
        "The extraction uniqueness proof failed.",
        uniqueness.details,
      );
    }
  }

  return {
    ok: true,
    output: { [extraction.output_path]: projected },
    proofs,
    failure: null,
  };
}

function proveCompleteness(node, map) {
  const relevantComplete = node.collection === "elements"
    ? map.truncated === false && map.enumeration_complete !== false
    : map.content_complete === true && map.content_truncated !== true;
  const complete = map.content_complete === true && relevantComplete;

  return {
    kind: "page_map_complete",
    ok: complete,
    details: {
      required: true,
      content_complete: map.content_complete,
      collection: node.collection,
      collection_complete: relevantComplete,
    },
  };
}

function proveUniqueness(items, fields) {
  const seen = new Set();
  for (let index = 0; index < items.length; index += 1) {
    const identity = JSON.stringify(fields.map((field) => (
      Object.hasOwn(items[index], field)
        ? { present: true, value: items[index][field] }
        : { present: false }
    )));
    if (seen.has(identity)) {
      return {
        kind: "uniqueness",
        ok: false,
        details: { unique_by: fields, duplicate_index: index },
      };
    }
    seen.add(identity);
  }
  return {
    kind: "uniqueness",
    ok: true,
    details: { unique_by: fields, observed_items: items.length },
  };
}

function matches(item, match) {
  if (normalizedText(item.role) !== normalizedText(match.role)) return false;

  for (const [field, mode, source] of [
    ["name", "exact", "name"],
    ["name_prefix", "prefix", "name"],
    ["name_contains", "contains", "name"],
    ["text", "exact", "text"],
    ["text_prefix", "prefix", "text"],
    ["text_contains", "contains", "text"],
  ]) {
    if (!Object.hasOwn(match, field)) continue;
    const observed = item[source];
    if (typeof observed !== "string") return false;
    const normalizedObserved = normalizedText(observed);
    const normalizedExpected = normalizedText(match[field]);
    if (mode === "exact") return normalizedObserved === normalizedExpected;
    if (mode === "prefix") return normalizedObserved.startsWith(normalizedExpected);
    return normalizedObserved.includes(normalizedExpected);
  }
  return true;
}

function normalizedText(value) {
  return typeof value === "string"
    ? value.trim().replace(/\s+/gu, " ")
    : value;
}

function project(item, fields) {
  const output = {};
  for (const field of fields) {
    if (typeof item[field] === "string") output[field] = item[field];
  }
  return output;
}

function readPageMap(value, collection) {
  if (!isPlainObject(value)) return { ok: false };

  try {
    const contentComplete = readOptionalBoolean(value, "content_complete");
    const enumerationComplete = readOptionalBoolean(value, "enumeration_complete");
    const contentTruncated = readOptionalBoolean(value, "content_truncated");
    const truncated = readOptionalBoolean(value, "truncated");
    const items = readItems(value, collection);

    return {
      ok: true,
      value: {
        content_complete: contentComplete,
        enumeration_complete: enumerationComplete,
        content_truncated: contentTruncated,
        truncated,
        items,
      },
    };
  } catch {
    return { ok: false };
  }
}

function readItems(pageMap, collection) {
  const descriptor = Object.getOwnPropertyDescriptor(pageMap, collection);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new TypeError();
  const items = descriptor.value;
  if (
    !Array.isArray(items) ||
    Object.getPrototypeOf(items) !== Array.prototype ||
    items.length > PAGE_MAP_ITEM_LIMIT
  ) {
    throw new TypeError();
  }

  const descriptors = Object.getOwnPropertyDescriptors(items);
  const keys = Reflect.ownKeys(descriptors).filter((key) => key !== "length");
  if (keys.length !== items.length) throw new TypeError();

  return Array.from({ length: items.length }, (_, index) => {
    const itemDescriptor = descriptors[String(index)];
    if (
      !itemDescriptor ||
      !Object.hasOwn(itemDescriptor, "value") ||
      itemDescriptor.enumerable !== true
    ) {
      throw new TypeError();
    }
    return readItem(itemDescriptor.value);
  });
}

function readItem(value) {
  if (!isPlainObject(value)) throw new TypeError();

  const role = readOptionalString(value, "role");
  const name = readOptionalString(value, "name") ?? readOptionalString(value, "label");
  const text = readOptionalString(value, "text");
  const visible = readOptionalNullableBoolean(value, "visible");

  return {
    ...(role === undefined ? {} : { role }),
    ...(name === undefined ? {} : { name }),
    ...(text === undefined ? {} : { text }),
    ...(visible === undefined ? {} : { visible }),
  };
}

function readOptionalBoolean(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "boolean") {
    throw new TypeError();
  }
  return descriptor.value;
}

function readOptionalNullableBoolean(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (
    !Object.hasOwn(descriptor, "value") ||
    (descriptor.value !== null && typeof descriptor.value !== "boolean")
  ) {
    throw new TypeError();
  }
  return descriptor.value;
}

function readOptionalString(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (
    !Object.hasOwn(descriptor, "value") ||
    typeof descriptor.value !== "string" ||
    descriptor.value.length > PAGE_MAP_STRING_LIMIT
  ) {
    throw new TypeError();
  }
  return descriptor.value;
}

function failed(proofs, code, message, details = {}) {
  return {
    ok: false,
    output: null,
    proofs,
    failure: { code, message, details },
  };
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
