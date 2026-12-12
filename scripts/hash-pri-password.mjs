#!/usr/bin/env node
/**
 * CLI sicuro per generare un hash scrypt per PRI_DEVELOPER_PASSWORD_HASH o pri_clients.password_hash.
 * Uso consigliato:
 *   PRI_PASSWORD="..." node scripts/hash-pri-password.mjs
 * oppure leggendo da stdin senza argomenti CLI (per evitare leakage nella history della shell).
 */

import { createRequire } from 'node:module';
import readline from 'node:readline';

const require = createRequire(import.meta.url);
const { hashPassword, MAX_PASSWORD_LEN } = require('../lib/pri-auth.js');

const MAX_STDIN_BYTES = MAX_PASSWORD_LEN * 4 + 16;

async function readStdin() {
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    return new Promise((resolve, reject) => {
      let answered = false;
      rl.on('close', () => {
        if (!answered) {
          reject(new Error('Input interrotto prima della conferma password.'));
        }
      });
      rl.question('Inserisci password da convertire in hash scrypt (non verrà salvata nei file): ', (ans) => {
        answered = true;
        rl.close();
        resolve(ans);
      });
    });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error(`Input stdin oltre il limite massimo consentito (${MAX_PASSWORD_LEN} caratteri).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main() {
  if (process.argv.length > 2) {
    console.error('Errore: non passare la password come argomento CLI. Usa la variabile d\'ambiente PRI_PASSWORD oppure stdin.');
    process.exit(1);
  }

  const hasEnvPassword = Object.prototype.hasOwnProperty.call(process.env, 'PRI_PASSWORD');
  const rawPassword = hasEnvPassword ? String(process.env.PRI_PASSWORD) : await readStdin();

  if (!rawPassword || rawPassword.length < 10 || rawPassword.length > MAX_PASSWORD_LEN) {
    console.error('Errore: specifica una password valida (minimo 10 caratteri, max 1024) tramite PRI_PASSWORD o stdin.');
    process.exit(1);
  }

  const hash = hashPassword(rawPassword);
  console.log(hash);
}

main().catch((err) => {
  console.error('Errore generazione hash scrypt:', err && err.message ? err.message : String(err));
  process.exit(1);
});
