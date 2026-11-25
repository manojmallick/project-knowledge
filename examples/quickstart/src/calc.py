"""Python calculation module for multi-language testing."""

def calculate_discount(price: float, discount_percent: float) -> float:
    """Calculates discounted price."""
    if price < 0 or discount_percent < 0:
        raise ValueError("Price and discount must be non-negative")
    discount = price * (discount_percent / 100.0)
    return round(price - discount, 2)


def process_order(subtotal: float, discount_percent: float) -> dict:
    """Processes an order with discount."""
    final_price = calculate_discount(subtotal, discount_percent)
    return {"subtotal": subtotal, "final_price": final_price}
