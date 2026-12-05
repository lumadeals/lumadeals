const PROJECT_ID = "luma-deals";

function getValue(field) {
  if (!field) return "";

  if (field.stringValue !== undefined) return field.stringValue;
  if (field.integerValue !== undefined) return Number(field.integerValue);
  if (field.doubleValue !== undefined) return Number(field.doubleValue);
  if (field.booleanValue !== undefined) return field.booleanValue;

  if (field.arrayValue?.values) {
    return field.arrayValue.values.map(getValue);
  }

  if (field.mapValue?.fields) {
    return convertFields(field.mapValue.fields);
  }

  return "";
}

function convertFields(fields = {}) {
  const result = {};

  for (const [key, value] of Object.entries(fields)) {
    result[key] = getValue(value);
  }

  return result;
}

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .trim();
}

const ALLOWED_ORIGINS = [
  "https://ai.lumadeals.shop",
  "https://www.lumadeals.shop",
  "https://lumadeals.shop"
];

export default async function handler(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader(
      "Access-Control-Allow-Origin",
      "https://ai.lumadeals.shop"
    );
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    // Paginate: Firestore returns one page at a time (the REST default is
    // 100 documents). Follow nextPageToken until exhausted so the API
    // returns the whole visible catalog, however large it grows (500+
    // products and beyond). Same pattern as api/sitemap.js.
    const products = [];
    let pageToken = null;
    let pages = 0;

    do {
      const params = new URLSearchParams({ pageSize: "300" });
      if (pageToken) params.set("pageToken", pageToken);

      const url =
        `https://firestore.googleapis.com/v1/projects/` +
        `${PROJECT_ID}/databases/(default)/documents/products?` +
        params.toString();

      const response = await fetch(url);

      if (!response.ok) {
        const errorText = await response.text();

        console.error("Firestore error:", errorText);

        return res.status(500).json({
          error: "Could not load Luma Deals products."
        });
      }

      const data = await response.json();
      const documents = data.documents || [];

      for (const doc of documents) {
        const product = convertFields(
          doc.fields || {}
        );

        products.push({
          id: doc.name?.split("/").pop() || "",
          ...product
        });
      }

      pageToken = data.nextPageToken || null;
      pages++;
    } while (pageToken && pages < 100);

    /* Markaz imports: pending/rejected products stay hidden.
       Legacy products have no status field and stay visible. */
    const visibleProducts = products.filter(
      (product) =>
        product.status !== "pending" &&
        product.status !== "rejected"
    );

    const query = normalize(
      req.query?.q || ""
    );

    let filteredProducts = visibleProducts;

    if (query) {
      const words = query
        .split(/\s+/)
        .filter(Boolean);

      /* Search only the visible products: the unfiltered list contains
         pending/rejected imports, which must never be served publicly. */
      filteredProducts = visibleProducts.filter((product) => {

        const searchableText = normalize([
          product.name,
          product.title,
          product.category,
          product.subcategory,
          product.description,
          product.brand,
          product.tags
        ].join(" "));

        return words.some((word) =>
          searchableText.includes(word)
        );
      });
    }

    return res.status(200).json({
      success: true,
      count: filteredProducts.length,
      products: filteredProducts
    });

  } catch (error) {

    console.error(
      "Products API error:",
      error
    );

    return res.status(500).json({
      error:
        error?.message ||
        "Products API failed."
    });
  }
}
