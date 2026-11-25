"""Unit tests for batch processing conforming to D-0002."""
import unittest
from src.batch import process_batch_discounts


class TestBatchDiscount(unittest.TestCase):
    def test_batch_success_and_error_handling(self):
        items = [
            {"id": "item-1", "price": 100.0, "discount_percent": 20.0},
            {"id": "item-2", "price": 50.0, "discount_percent": -10.0},  # Negative discount
            {"id": "item-3", "price": 80.0, "discount_percent": 150.0},  # >100% discount
            {"id": "item-4", "price": -20.0, "discount_percent": 10.0},  # Negative price
            {"id": "item-5", "price": 200.0, "discount_percent": 50.0},
        ]

        result = process_batch_discounts(items)

        self.assertEqual(result["total_processed"], 5)
        self.assertEqual(result["success_count"], 2)
        self.assertEqual(result["failure_count"], 3)
        self.assertEqual(result["successful"][0]["final_price"], 80.0)
        self.assertEqual(result["successful"][1]["final_price"], 100.0)


if __name__ == "__main__":
    unittest.main()
