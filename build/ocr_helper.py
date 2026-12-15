#!/usr/bin/env python3
"""
Text Extractor - OCR Helper Script
Processes images using Tesseract OCR and returns detected text with bounding boxes
"""

import sys
import json
import os

def check_dependencies():
    """Check if required dependencies are installed."""
    errors = []
    
    try:
        import pytesseract
    except ImportError:
        errors.append("pytesseract module not found. Install your distro's python3-pytesseract package (or re-run install.sh).")
    
    try:
        from PIL import Image
    except ImportError:
        errors.append("Pillow module not found. Install your distro's python3-pil / python3-pillow package (or re-run install.sh).")
    
    # Check for tesseract binary
    import shutil
    if not shutil.which('tesseract'):
        errors.append("Tesseract OCR not found. Install tesseract-ocr package.")
    
    return errors

def get_available_languages():
    """Get list of available Tesseract languages."""
    try:
        import pytesseract
        return pytesseract.get_languages()
    except Exception:
        return ['eng']

def resolve_language(language, available_langs):
    """
    Return the Tesseract language string to use.

    Tesseract accepts several languages joined with '+', for example
    'eng+deu'. Keep every requested language that is installed, and fall
    back to English (or the first installed language) only when none is.
    """
    requested = [part.strip() for part in (language or '').split('+') if part.strip()]
    installed = [part for part in requested if part in available_langs]
    if installed:
        return '+'.join(installed)
    if 'eng' in available_langs:
        return 'eng'
    if available_langs:
        return available_langs[0]
    return language or 'eng'

def process_image(image_path, language='eng'):
    """
    Process image with Tesseract OCR and return text regions with bounding boxes.
    
    Args:
        image_path: Path to the image file
        language: Tesseract language code (default: 'eng')
    
    Returns:
        Dictionary with OCR results including text and bounding boxes
    """
    import pytesseract
    from PIL import Image
    
    # Validate image path
    if not os.path.exists(image_path):
        return {
            'success': False,
            'error': f'Image file not found: {image_path}',
            'text': '',
            'regions': []
        }
    
    try:
        # Open image
        image = Image.open(image_path)
        image_width, image_height = image.size
        
        # Check which of the requested languages are installed
        language = resolve_language(language, get_available_languages())
        
        # Get detailed OCR data with bounding boxes
        ocr_data = pytesseract.image_to_data(image, lang=language, output_type=pytesseract.Output.DICT)
        
        # Collect recognised words
        regions = []
        n_boxes = len(ocr_data['text'])
        
        for i in range(n_boxes):
            text = ocr_data['text'][i].strip()
            conf = int(float(ocr_data['conf'][i]))
            
            # Skip empty text or low confidence
            if not text or conf < 0:
                continue
            
            regions.append({
                'text': text,
                'x': ocr_data['left'][i],
                'y': ocr_data['top'][i],
                'width': ocr_data['width'][i],
                'height': ocr_data['height'][i],
                'confidence': conf,
                'block_num': ocr_data['block_num'][i],
                'par_num': ocr_data['par_num'][i],
                'line_num': ocr_data['line_num'][i],
                'word_num': ocr_data['word_num'][i]
            })
        
        # Group words into lines. Tesseract numbers lines within each
        # paragraph, so a line is identified by block, paragraph and line
        # number together. Leaving out the paragraph merges the first line
        # of every paragraph in a block into one garbled line.
        line_regions = []
        lines_by_key = {}
        
        for region in regions:
            key = (region['block_num'], region['par_num'], region['line_num'])
            if key not in lines_by_key:
                lines_by_key[key] = {
                    'words': [],
                    'text': '',
                    'x': region['x'],
                    'y': region['y'],
                    'width': region['width'],
                    'height': region['height'],
                    'block_num': region['block_num'],
                    'par_num': region['par_num'],
                    'line_num': region['line_num']
                }
            
            line = lines_by_key[key]
            line['words'].append(region)
            
            # Update line bounding box
            right = max(line['x'] + line['width'], region['x'] + region['width'])
            bottom = max(line['y'] + line['height'], region['y'] + region['height'])
            line['x'] = min(line['x'], region['x'])
            line['y'] = min(line['y'], region['y'])
            line['width'] = right - line['x']
            line['height'] = bottom - line['y']
        
        # Build line text in reading order (dicts keep Tesseract's order)
        for line in lines_by_key.values():
            line['text'] = ' '.join(w['text'] for w in sorted(line['words'], key=lambda w: w['word_num']))
            line_regions.append(line)
        
        # Full text from the same pass, instead of running OCR a second time
        full_text = '\n'.join(line['text'] for line in line_regions)
        
        return {
            'success': True,
            'error': None,
            'text': full_text,
            'regions': regions,
            'lines': line_regions,
            'image_width': image_width,
            'image_height': image_height,
            'language': language
        }
        
    except pytesseract.TesseractNotFoundError:
        return {
            'success': False,
            'error': 'Tesseract OCR is not installed or not in PATH',
            'text': '',
            'regions': [],
            'lines': []
        }
    except Exception as e:
        return {
            'success': False,
            'error': str(e),
            'text': '',
            'regions': [],
            'lines': []
        }

def main():
    """Main entry point."""
    # Check arguments
    if len(sys.argv) < 2:
        result = {
            'success': False,
            'error': 'Usage: ocr_helper.py <image_path> [language]',
            'text': '',
            'regions': [],
            'lines': []
        }
        print(json.dumps(result))
        sys.exit(1)
    
    image_path = sys.argv[1]
    language = sys.argv[2] if len(sys.argv) > 2 else 'eng'
    
    # Check dependencies first
    dep_errors = check_dependencies()
    if dep_errors:
        result = {
            'success': False,
            'error': '; '.join(dep_errors),
            'text': '',
            'regions': [],
            'lines': []
        }
        print(json.dumps(result))
        sys.exit(1)
    
    # Process image
    result = process_image(image_path, language)
    
    # Output JSON result
    print(json.dumps(result))
    
    # Exit with appropriate code
    sys.exit(0 if result['success'] else 1)

if __name__ == '__main__':
    main()
