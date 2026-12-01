import { dirname, join } from 'node:path';
import { DataSource } from 'typeorm';
import { AccountService } from '../src/accounts/account.service';
import { decodeDraftPrompt, draftPromptButtons, encodeDraftPrompt } from '../src/capture/draft-prompt';
import { backupDatabase, restoreDatabase, validateDatabase } from '../src/data/backup';
import { buildDataSourceOptions } from '../src/data/data-source';
import { CapturePromptPointer1794000000000 } from '../src/data/migrations/1794000000000-CapturePromptPointer';
import { FinancialService } from '../src/financial/financial.service';
import { createTempDatabase, openDatabase } from './helpers/temp-database';

const migrations = buildDataSourceOptions(':memory:').migrations as Function[];
/**
 * Los prefijos que usan estas pruebas, buscados por el **nombre** de la migracion (no
 * por su posicion, que cambia con cada migracion nueva): `hastaB9` es justo antes del
 * puntero al prompt y `hastaB10` lo incluye.
 */
const indiceB10 = migrations.findIndex(
  (migration) =>
    new (migration as new () => { name: string })().name === new CapturePromptPointer1794000000000().name,
);
const hastaB9 = migrations.slice(0, indiceB10);
const hastaB10 = migrations.slice(0, indiceB10 + 1);
/** Las columnas historicas del borrador: la columna nueva se anade aparte. */
const CAPTURE_COLUMNS =
  'id, chatId, sourceKey, state, kind, amount, currency, accountId, occurredOn, description, sourceText, debtPayload, correctionTargetEventId, createdAt, updatedAt';

/**
 * Unidad 1 (botones de confirmar y cancelar): el puntero al prompt vigente del
 * borrador. La migracion es **aditiva**: anade una columna y no reescribe ni una fila
 * de las que ya existian.
 */
describe('Migracion del puntero al prompt del borrador', () => {
  it('anade la columna sin tocar las filas que ya estaban', async () => {
    const db = await createTempDatabase(hastaB9);
    const connections: DataSource[] = [];
    try {
      const before = await db.dataSource.query<{ name: string }[]>(`PRAGMA table_info("capture")`);
      expect(before.map((column) => column.name)).not.toContain('promptEventId');
      const account = await new AccountService(db.dataSource, db.transactions).add({
        name: 'Bolivares',
        currency: 'VES',
      });
      await new FinancialService(db.transactions).register({
        sourceKey: 'gasto',
        accountId: account.id,
        kind: 'expense',
        money: { currency: 'VES', minor: 150000n },
        occurredOn: '2026-11-02',
      });
      // Un borrador normal de B9: la migracion no lo toca.
      await db.dataSource.query(
        `INSERT INTO capture (id, chatId, sourceKey, state, kind, amount, currency, accountId, occurredOn, description, sourceText, createdAt, updatedAt)
         VALUES ('normal', 'chat-1', 'capture:normal', 'awaiting_confirmation', 'expense', '10', 'VES', ?, '2026-11-02', 'Cena', 'Cena 10 bs', '2026-11-02 00:00:00', '2026-11-02 00:00:00')`,
        [account.id],
      );
      const antes = await db.dataSource.query(`SELECT ${CAPTURE_COLUMNS} FROM capture`);

      // La base B9 abierta con todas las migraciones migra a B10.
      const upgraded = await openDatabase(db.path);
      connections.push(upgraded);

      const after = await upgraded.query<{ name: string }[]>(`PRAGMA table_info("capture")`);
      expect(after.map((column) => column.name)).toContain('promptEventId');
      // Las filas de B9 siguen iguales (la columna nueva viene vacia).
      expect(await upgraded.query(`SELECT ${CAPTURE_COLUMNS} FROM capture`)).toEqual(antes);
      expect(
        await upgraded.query(`SELECT promptEventId FROM capture`),
      ).toEqual([{ promptEventId: null }]);
      expect(() => validateDatabase(db.path)).not.toThrow();
    } finally {
      for (const connection of connections) if (connection.isInitialized) await connection.destroy();
      await db.cleanup();
    }
  });

  it('una copia tomada en B10 conserva el puntero al prompt y sus botones', async () => {
    const db = await createTempDatabase(hastaB10);
    const connections: DataSource[] = [];
    try {
      // El prompt real del borrador: el evento con el que concuerda el puntero.
      const metadata = encodeDraftPrompt({ kind: 'draft', phase: 'confirm' });
      await db.dataSource.query(
        `INSERT INTO capture_event (id, eventId, chatId, state, reply, captureState, movementId, metadata, createdAt, updatedAt)
         VALUES ('evento:1', 'telegram:1', 'chat-1', 'completed', 'Entendi esta operacion', 'awaiting_confirmation', NULL, ?, '2026-11-02 00:00:00', '2026-11-02 00:00:00')`,
        [metadata],
      );
      await db.dataSource.query(
        `INSERT INTO capture (id, chatId, sourceKey, state, kind, amount, currency, accountId, occurredOn, description, sourceText, promptEventId, createdAt, updatedAt)
         VALUES ('borrador', 'chat-1', 'capture:x', 'awaiting_confirmation', 'expense', '10', 'VES', NULL, '2026-11-02', 'Cena', 'Cena 10 bs', 'evento:1', '2026-11-02 00:00:00', '2026-11-02 00:00:00')`,
      );

      const backup = join(dirname(db.path), 'copia.sqlite');
      const restoredPath = join(dirname(db.path), 'restaurada.sqlite');
      await backupDatabase(db.path, backup);
      await restoreDatabase(backup, restoredPath);
      expect(() => validateDatabase(restoredPath)).not.toThrow();

      const restored = await openDatabase(restoredPath);
      connections.push(restored);
      // El puntero al prompt viaja con la copia.
      expect(await restored.query(`SELECT promptEventId FROM capture`)).toEqual([
        { promptEventId: 'evento:1' },
      ]);
      // Y el metadata del prompt tambien: el teclado se puede sacar tal cual estaba.
      const rows = await restored.query<{ metadata: string }[]>(`SELECT metadata FROM capture_event`);
      expect(rows).toEqual([{ metadata }]);
      const leido = decodeDraftPrompt(rows[0]!.metadata);
      expect(leido).toEqual({ kind: 'draft', phase: 'confirm' });
      expect(draftPromptButtons(leido)).toEqual([
        [
          { text: 'Confirmar', data: 'cap:confirm' },
          { text: 'Cancelar', data: 'cap:cancel' },
        ],
      ]);
    } finally {
      for (const connection of connections) if (connection.isInitialized) await connection.destroy();
      await db.cleanup();
    }
  });

  it.each(['columna', 'marcador'])('rechaza B10 parcial: %s', async (missing) => {
    const db = await createTempDatabase();
    try {
      if (missing === 'marcador') {
        await db.dataSource.query('DELETE FROM migrations WHERE name = ?', [
          new CapturePromptPointer1794000000000().name,
        ]);
      } else {
        await db.dataSource.query(`ALTER TABLE "capture" DROP COLUMN "promptEventId"`);
      }
      expect(() => validateDatabase(db.path)).toThrow(/B10/);
    } finally {
      await db.cleanup();
    }
  });

  it('el down quita la columna y no toca los movimientos', async () => {
    // El down historic es el de B10: la base se abre en ese prefijo, no en el ultimo.
    const db = await createTempDatabase(hastaB10);
    try {
      const account = await new AccountService(db.dataSource, db.transactions).add({
        name: 'Bolivares',
        currency: 'VES',
      });
      await new FinancialService(db.transactions).register({
        sourceKey: 'gasto',
        accountId: account.id,
        kind: 'expense',
        money: { currency: 'VES', minor: 150000n },
        occurredOn: '2026-11-02',
      });
      await db.dataSource.query(
        `INSERT INTO capture (id, chatId, sourceKey, state, kind, amount, currency, accountId, occurredOn, description, sourceText, promptEventId, createdAt, updatedAt)
         VALUES ('borrador', 'chat-1', 'capture:x', 'awaiting_confirmation', 'expense', '10', 'VES', ?, '2026-11-02', 'Cena', 'Cena 10 bs', 'evento:1', '2026-11-02 00:00:00', '2026-11-02 00:00:00')`,
        [account.id],
      );
      const movements = await db.dataSource.query(`SELECT * FROM movement`);

      await db.dataSource.undoLastMigration();

      const columns = await db.dataSource.query<{ name: string }[]>(`PRAGMA table_info("capture")`);
      expect(columns.map((column) => column.name)).not.toContain('promptEventId');
      // Los movimientos registrados no se tocan.
      expect(await db.dataSource.query(`SELECT * FROM movement`)).toEqual(movements);
      // El borrador sigue ahi: lo unico que se pierde es la version de sus botones.
      const rows = await db.dataSource.query<{ state: string }[]>(`SELECT state FROM capture`);
      expect(rows).toEqual([{ state: 'awaiting_confirmation' }]);
    } finally {
      await db.cleanup();
    }
  });
});
