"""Tests for build/ocr_helper.py.

Run with: python3 -m unittest discover -s tests
The OCR tests need Tesseract (English data), pytesseract, Pillow and the
DejaVu Sans font; they are skipped when any of these is missing.
"""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HELPER = os.path.join(ROOT, 'build', 'ocr_helper.py')
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'

spec = importlib.util.spec_from_file_location('ocr_helper', HELPER)
ocr_helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ocr_helper)


def ocr_available():
    if not shutil.which('tesseract') or not os.path.exists(FONT):
        return False
    try:
        import PIL  # noqa: F401
        import pytesseract  # noqa: F401
    except ImportError:
        return False
    return True


class ResolveLanguageTest(unittest.TestCase):
    def test_installed_language_is_kept(self):
        self.assertEqual(ocr_helper.resolve_language('deu', ['eng', 'deu']), 'deu')

    def test_combined_languages_are_kept(self):
        self.assertEqual(ocr_helper.resolve_language('eng+deu', ['eng', 'deu', 'osd']), 'eng+deu')

    def test_missing_part_of_combination_is_dropped(self):
        self.assertEqual(ocr_helper.resolve_language('eng+jpn', ['eng', 'deu']), 'eng')

    def test_missing_language_falls_back_to_english(self):
        self.assertEqual(ocr_helper.resolve_language('jpn', ['eng', 'deu']), 'eng')

    def test_falls_back_to_first_installed_without_english(self):
        self.assertEqual(ocr_helper.resolve_language('jpn', ['deu', 'fra']), 'deu')


@unittest.skipUnless(ocr_available(), 'Tesseract, pytesseract, Pillow or DejaVu Sans not installed')
class OcrTest(unittest.TestCase):
    PARAGRAPHS = [
        (80, 'Alpha bravo charlie delta echo foxtrot golf hotel india'),
        (30, 'juliet kilo lima mike november oscar papa quebec romeo'),
        (30, 'sierra tango uniform victor whiskey.'),
        (80, 'Second paragraph opens with an indent like a book does'),
        (30, 'and continues on this following line of the text block'),
        (30, 'before ending here.'),
    ]

    def setUp(self):
        from PIL import Image, ImageDraw, ImageFont
        self.tmp = tempfile.TemporaryDirectory()
        self.image_path = os.path.join(self.tmp.name, 'paragraphs.png')
        font = ImageFont.truetype(FONT, 22)
        image = Image.new('RGB', (1000, 260), 'white')
        draw = ImageDraw.Draw(image)
        y = 30
        for x, text in self.PARAGRAPHS:
            draw.text((x, y), text, fill='black', font=font)
            y += 32
        image.save(self.image_path)

    def tearDown(self):
        self.tmp.cleanup()

    def run_helper(self, *args):
        proc = subprocess.run(
            [sys.executable, HELPER, *args],
            capture_output=True, text=True, check=False,
        )
        return proc.returncode, json.loads(proc.stdout)

    def test_paragraphs_in_one_block_are_not_interleaved(self):
        code, result = self.run_helper(self.image_path, 'eng')
        self.assertEqual(code, 0, result)
        self.assertTrue(result['success'])
        self.assertEqual([line['text'] for line in result['lines']],
                         [text for _, text in self.PARAGRAPHS])
        self.assertEqual(result['text'], '\n'.join(text for _, text in self.PARAGRAPHS))

    def test_missing_image_reports_error(self):
        code, result = self.run_helper(os.path.join(self.tmp.name, 'missing.png'), 'eng')
        self.assertEqual(code, 1)
        self.assertFalse(result['success'])
        self.assertIn('not found', result['error'])


class UsageTest(unittest.TestCase):
    def test_no_arguments_prints_usage_json(self):
        proc = subprocess.run([sys.executable, HELPER], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 1)
        self.assertIn('Usage', json.loads(proc.stdout)['error'])


if __name__ == '__main__':
    unittest.main()
