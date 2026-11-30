import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_INLINE_DATA_BYTES,
  MAX_INLINE_IMAGE_URI_LENGTH,
  readInlineMetadata,
  readInlineRasterImage
} from './inline-data';

const metadata = {
  name: 'Castle in the Sky',
  description: '100% blue %20 sky'
};
const json = JSON.stringify(metadata);

it('rejects inline image URIs that cannot fit the existing database column', () => {
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.alloc(MAX_INLINE_IMAGE_URI_LENGTH)
  ]);
  expect(
    readInlineRasterImage(`data:image/png;base64,${bytes.toString('base64')}`)
  ).toBeUndefined();
});

it.each([
  `data:application/json;utf8,${json}`,
  `data:application/json,${encodeURIComponent(json)}`,
  `data:application/json;charset=utf-8,${encodeURIComponent(json)}`,
  `data:application/json;base64,${Buffer.from(json).toString('base64')}`
])(
  'decodes bounded inline metadata without changing nested strings: %s',
  (uri) => {
    expect(readInlineMetadata(uri)).toEqual(metadata);
  }
);

it.each(['eyJ4IjowfQ==', 'eyJ4IjowfQ'])(
  'accepts canonical padded or unpadded base64 JSON: %s',
  (payload) => {
    expect(
      readInlineMetadata(`data:application/json;base64,${payload}`)
    ).toEqual({ x: 0 });
  }
);

it.each([
  'data:application/json;utf8,not-json',
  'data:application/json,%zz',
  'data:application/json;base64,eyJuYW1lIjoiYSJ9!!',
  'data:application/json;base64,eyJ4IjowfR==',
  'data:application/json;base64,eyJ4IjowfQ===',
  'data:text/html,{"name":"wrong type"}',
  'data:application/json;unknown,{"name":"wrong encoding"}',
  'https://example.com/token.json',
  `data:application/json,${JSON.stringify({ name: 'x'.repeat(MAX_INLINE_DATA_BYTES) })}`,
  `data:application/json;base64,${Buffer.alloc(MAX_INLINE_DATA_BYTES + 1).toString('base64')}`
])('rejects malformed, unsupported or oversized inline metadata', (uri) => {
  expect(readInlineMetadata(uri)).toBeUndefined();
});

it.each(['png', 'jpeg', 'gif', 'webp'])(
  'accepts byte-identified inline %s within the byte limit',
  (format) => {
    const bytes = readFileSync(
      join(__dirname, '../../../scripts/media-fixtures', format)
    );
    const uri = `data:image/${format};base64,${bytes.toString('base64')}`;
    expect(readInlineRasterImage(uri, bytes.length)).toEqual({
      bytes,
      contentType: `image/${format}`
    });
    expect(readInlineRasterImage(uri, bytes.length - 1)).toBeUndefined();
  }
);

it.each([
  'data:image/png;base64,PHN2Zz48L3N2Zz4=',
  'data:image/png;base64,iVBORw0KGgo!',
  'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
  'data:text/html;base64,PHN2Zz48L3N2Zz4=',
  'data:image/png,unencoded',
  'data:__proto__;base64,AAAA'
])(
  'rejects unsupported types, mismatched bytes and malformed base64',
  (uri) => {
    expect(readInlineRasterImage(uri)).toBeUndefined();
  }
);
