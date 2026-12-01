import base64
import importlib.util
import io
import os
import struct
import zlib
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace

from PIL import Image

PLUGIN = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('image_adapter', PLUGIN / 'adapter.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ImageUpload(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.adapter = module.Adapter()
        self.adapter.workspace = self.root
        self.adapter.deck = self.root / 'deck'
        self.adapter.cache = self.root / 'cache'
        self.adapter.python = Path(sys.executable)
        self.adapter.deck.mkdir()
        self.adapter.cache.mkdir()
        self.control = SimpleNamespace(cancelled=threading.Event(), progress=lambda _: None)

    def image(self, size=(32, 16), kind='PNG'):
        stream = io.BytesIO()
        Image.new('RGB', size, '#fe179b').save(stream, format=kind)
        return stream.getvalue()

    def send(self, blob, offset=0, total=None, upload=None, mime='image/png'):
        args = dict(offset=offset, totalBytes=total or len(blob), mimeType=mime,
                    contentBase64=base64.b64encode(blob).decode())
        if upload:
            args['uploadId'] = upload
        return self.adapter.call('image_upload', args, {'callId':'upload'}, self.control)

    def test_chunks_publish_one_content_addressed_image(self):
        blob = self.image()
        part = self.send(blob[:20], total=len(blob))
        self.assertTrue(part['ok'], part)
        self.assertFalse(part['data']['complete'])
        self.assertFalse((self.adapter.deck / '.manimble-assets').exists())
        done = self.send(blob[20:], 20, len(blob), part['data']['uploadId'])
        self.assertTrue(done['ok'], done)
        self.assertEqual((done['data']['width'], done['data']['height']), (32,16))
        asset = self.adapter.deck / '.manimble-assets' / done['data']['assetId']
        self.assertEqual(asset.read_bytes(), blob)
        self.assertEqual(done['resources'][0]['type'], 'manimble.image')
        self.assertEqual(done['changes'][0]['afterRevision'], done['resources'][0]['revision'])
        self.assertEqual(Path(self.adapter.resolve(done['resources'][0])['path']), asset)
        again = self.send(blob)
        self.assertEqual(again['data']['assetId'], done['data']['assetId'])
        self.assertEqual(again['changes'], [])
        self.assertEqual(len(list(asset.parent.iterdir())), 1)

    def test_larger_than_protocol_frame_uses_bounded_chunks(self):
        blob = io.BytesIO()
        Image.frombytes('RGB', (800,800), os.urandom(800*800*3)).save(blob, format='PNG')
        data = blob.getvalue()
        self.assertGreater(len(data), 1024*1024)
        upload = None
        for offset in range(0, len(data), 256*1024):
            result = self.send(data[offset:offset+256*1024], offset, len(data), upload)
            self.assertTrue(result['ok'], result)
            upload = result['data']['uploadId']
        self.assertTrue(result['data']['complete'])

    def test_bad_offset_does_not_consume_data(self):
        blob = self.image()
        start = self.send(blob[:20], total=len(blob))
        self.assertTrue(start['ok'], start)
        upload = start['data']['uploadId']
        bad = self.send(blob[20:], 21, len(blob), upload)
        self.assertEqual(bad['error']['code'], 'UPLOAD_OFFSET')
        self.assertTrue(self.send(blob[20:], 20, len(blob), upload)['ok'])

    def test_bad_input_never_creates_assets_or_changes_sources(self):
        source = self.adapter.deck / 'slides.py'
        source.write_text('original source')
        for blob, mime, code in [(b'not an image','image/png','INVALID_IMAGE'),
                                 (self.image(),'image/jpeg','INVALID_IMAGE'),
                                 (self.image(),'image/svg+xml','INVALID_IMAGE'),
                                 (b'x' * (256*1024 + 1),'image/png','IMAGE_TOO_LARGE')]:
            with self.subTest(mime=mime, length=len(blob)):
                result = self.send(blob, mime=mime)
                self.assertEqual(result['error']['code'], code, result)
        result = self.send(b'x', total=20*1024*1024+1)
        self.assertEqual(result['error']['code'], 'IMAGE_TOO_LARGE')
        self.assertEqual(source.read_text(), 'original source')
        self.assertFalse((self.adapter.deck / '.manimble-assets').exists())

    def test_expiry_cancellation_and_deactivate_clear_partials(self):
        blob = self.image()
        start = self.send(blob[:20], total=len(blob))
        self.assertTrue(start['ok'], start)
        self.adapter.upload['updated'] -= 601
        result = self.send(blob[20:], 20, len(blob), start['data']['uploadId'])
        self.assertEqual(result['error']['code'], 'UPLOAD_EXPIRED')
        self.assertEqual(list(self.adapter.cache.glob('image-upload-*')), [])
        self.send(blob[:20], total=len(blob))
        self.control.cancelled.set()
        self.assertEqual(self.send(blob)['error']['code'], 'CANCELLED')
        self.assertEqual(list(self.adapter.cache.glob('image-upload-*')), [])
        self.control.cancelled.clear()
        self.send(blob[:20], total=len(blob))
        self.adapter.deactivate({})
        self.assertEqual(list(self.adapter.cache.glob('image-upload-*')), [])

    def test_symlink_asset_directory_cannot_write_outside_deck(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (self.adapter.deck / '.manimble-assets').symlink_to(outside, target_is_directory=True)
        result = self.send(self.image())
        self.assertFalse(result['ok'])
        self.assertEqual(result['error']['code'], 'INVALID_PATH')
        self.assertEqual(list(outside.iterdir()), [])

    def test_invalid_encoding_and_pixel_bomb_are_rejected(self):
        blob = bytearray(self.image())
        blob[16:24] = struct.pack('>II',8000,6000)
        blob[29:33] = struct.pack('>I',zlib.crc32(blob[12:29]))
        result = self.send(blob)
        self.assertEqual(result['error']['code'],'INVALID_IMAGE')
        bad = self.adapter.call('image_upload',dict(offset=0,totalBytes=3,mimeType='image/png',contentBase64='!!!!'),{},self.control)
        self.assertEqual(bad['error']['code'],'INVALID_IMAGE')
        with self.assertRaises(module.ProtocolError):
            self.adapter.image_asset('../outside.png')
        with self.assertRaises(module.ProtocolError):
            self.adapter.image_asset('a'*64+'.png')


if __name__ == '__main__':
    unittest.main()
