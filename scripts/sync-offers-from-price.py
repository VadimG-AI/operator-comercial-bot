# Aliniază catalogul vânzătorului la foaia `Price` din `Price Trend Spot.xlsx`, sursa prețurilor de bază.
# Un SKU care nu e în foaie devine inactiv: vânzătorul nu spune un preț, conversația merge la operator.
# Un SKU nou din foaie intră în catalog cu numele din prima linie a descrierii.
# Ofertele pe reclamă (`ad-routes.json`) rămân separate și au prioritate.
import hashlib
import json
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
WORKBOOK = Path(r"D:\AI Projects\Price Trend Spot.xlsx")
OFFERS = ROOT / "fixtures" / "catalog" / "offers.json"
PRODUCTS = ROOT / "fixtures" / "catalog" / "products.json"
SKU_COL, DESCRIPTION_COL, PRICE_COLS = 2, 3, {1: 4, 2: 5, 3: 6}
MAX_NAME = 70


def merged_values(sheet):
    # Prețul unui produs cu mai multe culori poate fi într-o celulă îmbinată pe mai multe rânduri.
    values = {}
    for merged in sheet.merged_cells.ranges:
        value = sheet.cell(merged.min_row, merged.min_col).value
        for row in range(merged.min_row, merged.max_row + 1):
            for col in range(merged.min_col, merged.max_col + 1):
                values[(row, col)] = value
    return values


sheet = openpyxl.load_workbook(WORKBOOK, data_only=True)["Price"]
merged = merged_values(sheet)


def cell(row, col):
    return merged.get((row, col), sheet.cell(row, col).value)


def product_name(description, sku):
    lines = [line.strip() for line in str(description or "").splitlines() if line.strip()]
    return lines[0][:MAX_NAME].strip() if lines else sku


price = {}
for row in range(2, sheet.max_row + 1):
    # O celulă poate avea mai multe variante, una sub alta sau pe același rând, toate cu același preț.
    for sku in str(cell(row, SKU_COL) or "").split():
        values = {quantity: cell(row, col) for quantity, col in PRICE_COLS.items()}
        if all(isinstance(value, (int, float)) for value in values.values()):
            price.setdefault(sku, (row, values, product_name(cell(row, DESCRIPTION_COL), sku)))

digest = hashlib.sha256(WORKBOOK.read_bytes()).hexdigest().upper()
source = {"workbookPath": str(WORKBOOK), "sheet": "Price", "sha256": digest}

document = json.loads(OFFERS.read_text(encoding="utf-8"))
document["source"] = source
offers = document["offers"]["productOffers"]
changed = deactivated = 0
for offer in offers:
    entry = price.get(offer["sku"])
    value = entry[1].get(offer["quantity"]) if entry else None
    if isinstance(value, (int, float)):
        if offer["price"] != value or offer["status"] != "active":
            changed += 1
        offer.update(price=value, status="active", sourceId=f"Price!D{entry[0]}:F{entry[0]}")
    elif offer["status"] == "active":
        offer["status"] = "inactive"
        deactivated += 1

catalog = json.loads(PRODUCTS.read_text(encoding="utf-8"))
catalog["source"] = source
known_products = {product["sku"]: product for product in catalog["products"]}
updated_products = 0
for sku, (row, values, name) in price.items():
    product = known_products.get(sku)
    description = str(cell(row, DESCRIPTION_COL) or "").strip()
    if product is None or not description:
        continue
    replacement = {
        "description": description,
        "basePrice": values[1],
        "status": "active",
        "sourceId": f"Price!B{row}:C{row}",
    }
    if any(product.get(key) != value for key, value in replacement.items()):
        updated_products += 1
    product.update(replacement)

known = set(known_products)
added = sorted(set(price) - known)
for sku in added:
    row, values, name = price[sku]
    catalog["products"].append({
        "sku": sku,
        "name": name,
        "description": str(cell(row, DESCRIPTION_COL) or ""),
        "basePrice": values[1],
        "status": "active",
        "sourceId": f"Price!B{row}:C{row}",
    })
    for quantity, value in values.items():
        offers.append({
            "sku": sku,
            "quantity": quantity,
            "price": value,
            "deliveryIncluded": quantity > 1,
            "status": "active",
            "sourceId": f"Price!D{row}:F{row}",
        })

OFFERS.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
PRODUCTS.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")

print(
    "preturi schimbate:", changed,
    "| oferte dezactivate:", deactivated,
    "| produse actualizate:", updated_products,
    "| produse noi:", len(added),
)
print("in catalog fara pret:", sorted({o["sku"] for o in offers if o["status"] != "active"}))
