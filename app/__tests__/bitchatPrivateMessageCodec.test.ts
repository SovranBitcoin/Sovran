/**
 * @jest-environment node
 */

/**
 * The private-message codec, as patched into the vendored Swift and Kotlin.
 *
 * Sovran extends bitchat's content length: `0xFF` means a two-byte length
 * follows. Stock bitchat writes exactly 255 bytes of content with a one-byte
 * length, which is also `0xFF`. The patched decoders must read both, and what
 * the patched encoders write must not change, so every shipped Sovran still
 * reads every other.
 *
 * This compiles the two patched source files on their own and runs their real
 * `PrivateMessagePacket` against packets built here byte by byte. It needs
 * `swiftc` (with Foundation), or `kotlinc` and `java`, on PATH, and the
 * vendored sources the patch scripts produce; a platform missing either is
 * skipped with a warning, as the other vendored-source guards are. On NixOS:
 *
 *   nix develop --impure --expr 'with (builtins.getFlake "nixpkgs").legacyPackages.${builtins.currentSystem};
 *     (mkShell.override { stdenv = swiftPackages.stdenv; }) {
 *       nativeBuildInputs = [ swift kotlin jre bun nodejs ]; buildInputs = [ swiftPackages.Foundation ]; }' \
 *     -c bun run --cwd app jest __tests__/bitchatPrivateMessageCodec.test.ts
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const appRoot = path.resolve(__dirname, '..');
const moduleRoot = path.join(appRoot, 'modules/bitchat-module');

const ID = '0F4C1E1A-9B0E-4E57-9E0B-3D3B3A3F2C11';
const utf8 = (text: string) => Buffer.from(text, 'utf8');
const field = (type: number, length: number[], value: Buffer) =>
  Buffer.concat([Buffer.from([type, ...length]), value]);

/** As stock bitchat writes it on both platforms: one length byte per field, content last. */
const stockPacket = (content: Buffer, id = utf8(ID)) =>
  Buffer.concat([field(0x00, [id.length], id), field(0x01, [content.length], content)]);

/** As Sovran writes it: content of 255 bytes or more gets `0xFF` and a two-byte length. */
const sovranPacket = (content: Buffer, declared = content.length) =>
  declared <= 0xfe
    ? stockPacket(content)
    : Buffer.concat([
        field(0x00, [ID.length], utf8(ID)),
        field(0x01, [0xff, declared >> 8, declared & 0xff], content),
      ]);

const text = (bytes: number, letter = 'a') => utf8(letter.repeat(bytes));

/** What a decoder must make of each packet: the content, or null for no message. */
const DECODES: [name: string, packet: Buffer, content: Buffer | null][] = [
  ['a stock message of exactly 255 bytes', stockPacket(text(255)), text(255)],
  ['a stock message of 255 bytes of multibyte text', stockPacket(text(85, '€')), text(85, '€')],
  ['a stock message of 254 bytes', stockPacket(text(254)), text(254)],
  ['a short stock message', stockPacket(utf8('hello')), utf8('hello')],
  ['an empty stock message', stockPacket(utf8('')), utf8('')],
  ['a Sovran message of 255 bytes', sovranPacket(text(255, 'b')), text(255, 'b')],
  ['a Sovran message of 256 bytes', sovranPacket(text(256, 'b')), text(256, 'b')],
  ['a Sovran message of 300 bytes', sovranPacket(text(300, 'b')), text(300, 'b')],
  ['a Sovran payment-sized message', sovranPacket(text(2000, 'b')), text(2000, 'b')],
  ['the longest Sovran message', sovranPacket(text(0xffff, 'b')), text(0xffff, 'b')],
  ['a Sovran message cut short', sovranPacket(text(100, 'b'), 300), null],
  ['a marker with nothing after it', sovranPacket(utf8(''), 300).subarray(0, -2), null],
  ['a marker with half a length after it', sovranPacket(utf8(''), 300).subarray(0, -1), null],
  ['a 255-byte message ID', stockPacket(utf8('hello'), text(255, 'i')), null],
  // Content is the last field. Its complete extended encoding takes at least 257 bytes after the marker.
  [
    'a stock 255-byte message whose prefix looks like a short extended length',
    stockPacket(Buffer.concat([Buffer.from([0x00, 0x05]), text(253)])),
    Buffer.concat([Buffer.from([0x00, 0x05]), text(253)]),
  ],
  [
    'a Sovran message cut to exactly 255 bytes after the marker (read as stock)',
    sovranPacket(text(253, 'b'), 600),
    Buffer.concat([Buffer.from([600 >> 8, 600 & 0xff]), text(253, 'b')]),
  ],
];

/** What an encoder must write: unchanged by the decoder fix. Null is "refused". */
const ENCODES: [name: string, content: Buffer, packet: Buffer | null][] = [
  ['nothing', utf8(''), sovranPacket(utf8(''))],
  ['254 bytes, in the stock form', text(254), stockPacket(text(254))],
  ['255 bytes, in the extended form', text(255), sovranPacket(text(255))],
  ['256 bytes', text(256), sovranPacket(text(256))],
  ['a payment-sized message', text(2000), sovranPacket(text(2000))],
  ['65,535 bytes', text(0xffff), sovranPacket(text(0xffff))],
  ['65,536 bytes', text(0x10000), null],
];

/** Reads `d <packet>` and `e <id> <content>` lines in hex; answers one line each. */
const SWIFT_MAIN = `import Foundation

func bytes(_ hex: Substring) -> Data {
    var out = Data()
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        out.append(UInt8(hex[index..<next], radix: 16)!)
        index = next
    }
    return out
}
func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

while let line = readLine() {
    let parts = line.split(separator: " ", omittingEmptySubsequences: false)
    if parts[0] == "d" {
        if let packet = PrivateMessagePacket.decode(from: bytes(parts[1])) {
            print("ok \\(hex(Data(packet.messageID.utf8))) \\(hex(Data(packet.content.utf8)))")
        } else {
            print("nil")
        }
    } else {
        let packet = PrivateMessagePacket(
            messageID: String(decoding: bytes(parts[1]), as: UTF8.self),
            content: String(decoding: bytes(parts[2]), as: UTF8.self)
        )
        print(packet.encode().map(hex) ?? "nil")
    }
}
`;

const KOTLIN_MAIN = `import com.bitchat.android.model.PrivateMessagePacket

fun bytes(hex: String) = ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
fun hex(data: ByteArray) = data.joinToString("") { "%02x".format(it) }

fun main() {
    while (true) {
        val parts = (readLine() ?: break).split(" ")
        if (parts[0] == "d") {
            val packet = PrivateMessagePacket.decode(bytes(parts[1]))
            println(if (packet == null) "nil" else "ok \${hex(packet.messageID.toByteArray())} \${hex(packet.content.toByteArray())}")
        } else {
            val packet = PrivateMessagePacket(String(bytes(parts[1])), String(bytes(parts[2])))
            println(packet.encode()?.let(::hex) ?: "nil")
        }
    }
}
`;
/** The two Android names the vendored file imports; it uses nothing else from the platform. */
const KOTLIN_STUBS = {
  'Parcelable.kt': 'package android.os\ninterface Parcelable\n',
  'Parcelize.kt': 'package kotlinx.parcelize\nannotation class Parcelize\n',
};

const onPath = (tool: string, flag: string) => spawnSync(tool, [flag]).status === 0;

interface Platform {
  name: string;
  /** The vendored file after the patch script has run. */
  source: string;
  tools: boolean;
  /** Compile the patched source with the harness; returns the command that runs it. */
  build: (dir: string, source: string) => [command: string, args: string[]];
}

const PLATFORMS: Platform[] = [
  {
    name: 'iOS (Swift)',
    source: path.join(moduleRoot, 'ios/BitChatVendor/bitchat/Protocols/Packets.swift'),
    tools: onPath('swiftc', '--version'),
    build: (dir, source) => {
      fs.writeFileSync(path.join(dir, 'main.swift'), SWIFT_MAIN);
      execFileSync('swiftc', [source, 'main.swift', '-o', 'codec'], { cwd: dir, stdio: 'pipe' });
      return [path.join(dir, 'codec'), []];
    },
  },
  {
    name: 'Android (Kotlin)',
    source: path.join(moduleRoot, 'android/vendor-src/com/bitchat/android/model/NoiseEncrypted.kt'),
    tools: onPath('kotlinc', '-version') && onPath('java', '-version'),
    build: (dir, source) => {
      fs.writeFileSync(path.join(dir, 'Main.kt'), KOTLIN_MAIN);
      for (const [file, body] of Object.entries(KOTLIN_STUBS)) {
        fs.writeFileSync(path.join(dir, file), body);
      }
      execFileSync(
        'kotlinc',
        [source, 'Main.kt', ...Object.keys(KOTLIN_STUBS), '-include-runtime', '-d', 'codec.jar'],
        { cwd: dir, stdio: 'pipe' }
      );
      return ['java', ['-jar', path.join(dir, 'codec.jar')]];
    },
  },
];

// Compiling Kotlin takes most of a minute on a cold machine.
jest.setTimeout(300_000);

// Runs everywhere, compilers or not: the rule the compiled tests check is in both scripts.
it('carries the same reading of 0xFF in both patch scripts', () => {
  const scripts = path.join(moduleRoot, 'scripts');
  const ios = fs.readFileSync(path.join(scripts, 'patch-bitchat-imports.js'), 'utf8');
  const android = fs.readFileSync(path.join(scripts, 'sync-bitchat-android.js'), 'utf8');
  expect(ios).toContain('type != .content || data.count - offset != 255');
  expect(ios).toContain('} else if data.count - offset != 255 {');
  expect(android).toContain('type != TLVType.CONTENT || data.size - offset != 255');
  expect(android).toContain('} else if (data.size - offset != 255) {');
  // iOS is patched in place, so a checkout the earlier script patched must be brought up.
  expect(ios).toContain('.replace(EXTENDED_PM_DECODE_EARLIER_READ, EXTENDED_PM_DECODE_READ)');
});

describe.each(PLATFORMS)('the patched private-message codec on $name', (platform) => {
  // Only a source the patch script has been over: a bare checkout holds stock's codec.
  const patched =
    fs.existsSync(platform.source) && fs.readFileSync(platform.source, 'utf8').includes('[sovran]');
  const runnable = platform.tools && patched;
  if (!runnable) {
    // eslint-disable-next-line no-console
    console.warn(
      `[bitchatPrivateMessageCodec] ${platform.name}: ${
        patched ? 'no compiler on PATH' : 'patched vendor source absent'
      }; skipping`
    );
  }
  const itRuns = runnable ? it : it.skip;

  let dir = '';
  let answers: string[] = [];
  const requests = [
    ...DECODES.map(([, packet]) => `d ${packet.toString('hex')}`),
    ...ENCODES.map(([, content]) => `e ${utf8(ID).toString('hex')} ${content.toString('hex')}`),
  ];

  beforeAll(() => {
    if (!runnable) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovran-pm-codec-'));
    const [command, args] = platform.build(dir, platform.source);
    answers = execFileSync(command, args, {
      input: `${requests.join('\n')}\n`,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .trimEnd()
      .split('\n');
  });
  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  itRuns('answers every packet', () => {
    expect(answers).toHaveLength(requests.length);
  });

  itRuns.each(DECODES.map(([name, , content], index) => ({ name, content, index })))(
    'reads $name',
    ({ content, index }) => {
      const expected =
        content === null ? 'nil' : `ok ${utf8(ID).toString('hex')} ${content.toString('hex')}`;
      expect(answers[index]).toBe(expected);
    }
  );

  itRuns.each(ENCODES.map(([name, , packet], index) => ({ name, packet, index })))(
    'still writes $name as before',
    ({ packet, index }) => {
      expect(answers[DECODES.length + index]).toBe(
        packet === null ? 'nil' : packet.toString('hex')
      );
    }
  );
});
