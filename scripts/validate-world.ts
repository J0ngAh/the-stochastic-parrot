// npm run validate:world. Plain node (Node 24 strips the types): checks that every file in world/rooms/ is
// imported by src/world and that the files obey docs/world-contract.md. Importing src/world also validates
// the imported rooms and throws if they are invalid.
import { readdirSync, readFileSync } from 'node:fs';
import { ROOM_FILES, validateWorld, type Room } from '../src/world/index.ts';

const dir = new URL('../world/rooms/', import.meta.url);
const files = readdirSync(dir).sort();
const errors: string[] = [];
const listed = [...ROOM_FILES].sort();
if (files.join() !== listed.join()) {
  errors.push(`world/rooms has [${files.join(', ')}] but src/world imports [${listed.join(', ')}]`);
}
const jsonFiles = files.filter((f) => f.endsWith('.json'));
const rooms = jsonFiles.map((f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as Room);
errors.push(...validateWorld(rooms, jsonFiles));

if (errors.length) {
  console.error(`World invalid:\n${errors.join('\n')}`);
  process.exit(1);
}
console.log(`World valid: ${rooms.length} rooms (${rooms.map((r) => r.id).join(', ')}).`);
