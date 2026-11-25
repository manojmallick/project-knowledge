"""In-memory batch discount processing conforming to D-0002."""
from typing import List, Dict, Any
from src.calc import calculate_discount


def process_batch_discounts(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Processes a batch of discount calculations with error boundaries.

    Enforces D-0002 constraints:
    - 0.0 <= discount_percent <= 100.0
    - Catches invalid inputs per item without crashing batch
    - Returns structured success and error reporting
    """
    successful = []
    failed = []

    for item in items:
        item_id = item.get("id", "unknown")
        price = item.get("price")
        discount = item.get("discount_percent", 0.0)

        if not isinstance(price, (int, float)) or not isinstance(discount, (int, float)):
            failed.append({"id": item_id, "error": "Invalid numeric price or discount"})
            continue

        if discount < 0.0 or discount > 100.0 or price < 0.0:
            failed.append({"id": item_id, "error": f"Inputs out of bounds (price={price}, discount={discount}%)"})
            continue

        final_price = calculate_discount(price, discount)
        successful.append({"id": item_id, "original_price": price, "final_price": final_price})

    return {
        "total_processed": len(items),
        "success_count": len(successful),
        "failure_count": len(failed),
        "successful": successful,
        "failed": failed,
    }
