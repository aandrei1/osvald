"""Tests for the OCR engine's reading-order and box mapping helpers."""

from __future__ import annotations

import numpy as np

from app.schemas import BoundingBox
from app.services.paddle import PaddleOcrEngine, _reading_order, _to_bbox


class TestReadingOrder:
    def test_orders_rows_top_to_bottom_then_inside_a_row_left_to_right(self) -> None:
        boxes = np.array(
            [
                [10, 60, 50, 80],  # below
                [60, 12, 100, 32],  # right
                [10, 10, 50, 30],  # left
            ]
        )

        assert _reading_order(3, boxes) == [2, 1, 0]

    def test_keeps_detection_order_when_boxes_are_missing(self) -> None:
        assert _reading_order(2, None) == [0, 1]

    def test_keeps_detection_order_when_the_lengths_disagree(self) -> None:
        assert _reading_order(2, [[0, 0, 1, 1]]) == [0, 1]

    def test_handles_an_empty_result(self) -> None:
        assert _reading_order(0, None) == []


class FakeModel:
    """Detects the lower line first, as PaddleOCR may."""

    def predict(self, _image: object) -> list[dict[str, object]]:
        return [
            {
                "rec_texts": ["below", "above"],
                "rec_boxes": np.array([[0, 60, 40, 80], [5, 10, 25, 30]]),
                "rec_scores": [0.5, 0.9],
            }
        ]


def test_each_block_keeps_its_own_box_and_score_when_reordered() -> None:
    engine = PaddleOcrEngine(language="ro")
    engine._model = FakeModel()

    blocks = engine.recognize_array(np.zeros((1, 1, 3)))

    assert [(b.text, b.confidence, b.bbox) for b in blocks] == [
        ("above", 0.9, BoundingBox(x=5, y=10, width=20, height=20)),
        ("below", 0.5, BoundingBox(x=0, y=60, width=40, height=20)),
    ]


class TestToBbox:
    def test_converts_origin_and_size(self) -> None:
        assert _to_bbox([10, 20, 60, 80]) == BoundingBox(x=10, y=20, width=50, height=60)

    def test_a_missing_box_becomes_zeroes(self) -> None:
        assert _to_bbox(None) == BoundingBox(x=0, y=0, width=0, height=0)

    def test_a_short_box_becomes_zeroes(self) -> None:
        assert _to_bbox([1, 2]) == BoundingBox(x=0, y=0, width=0, height=0)
