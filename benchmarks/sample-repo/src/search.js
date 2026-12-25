/** Products in the sample shop. */
export const products = [
  { id: 1, name: "Notebook", category: "stationery", price: 60 },
  { id: 2, name: "Pen", category: "stationery", price: 10 },
  { id: 3, name: "Backpack", category: "bags", price: 900 },
  { id: 4, name: "Water Bottle", category: "kitchen", price: 250 },
];

/** Products whose name contains the query text. */
export function searchProducts(query) {
  return products.filter((product) => product.name.includes(query));
}

/** Products in one category. */
export function productsInCategory(category) {
  return products.filter((product) => product.category === category);
}
