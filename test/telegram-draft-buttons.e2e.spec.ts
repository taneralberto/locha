import { Logger } from '@nestjs/common';
import { Account } from '../src/accounts/account.entity';
import { AccountService } from '../src/accounts/account.service';
import { BudgetService } from '../src/budgets/budget.service';
import { GoalService } from '../src/savings/goal.service';
import { SavingsService } from '../src/savings/savings.service';
import { CaptureService } from '../src/capture/capture.service';
import { InferenceBudgetService } from '../src/capture/inference-budget.service';
import { TelegramSettings } from '../src/config/configuration';
import { TransactionRunner } from '../src/data/transaction.runner';
import { DebtService } from '../src/debts/debt.service';
import { FinancialService } from '../src/financial/financial.service';
import { Movement } from '../src/financial/movement.entity';
import { CaptureEvent } from '../src/capture/capture-event.entity';
import { TelegramInbox } from '../src/telegram/telegram-inbox.entity';
import { TelegramOutbox } from '../src/telegram/telegram-outbox.entity';
import { TelegramCommands } from '../src/telegram/telegram-commands';
import { TelegramMessage, TelegramUpdate } from '../src/telegram/telegram-update';
import { TelegramService } from '../src/telegram/telegram.service';
import { Operation } from '../src/interpreter/operation.schema';
import { FakeInterpreter } from './helpers/fake-interpreter';
import { FakeTelegramClient, waitUntil } from './helpers/fake-telegram';
import { createTempDatabase, TempDatabase } from './helpers/temp-database';

const USER_ID = 111;
const CHAT_ID = 111;
const RECEIVED_AT = '2026-11-10T20:00:00.000Z';

const SETTINGS: TelegramSettings = {
  enabled: true,
  partial: false,
  botToken: 'token-de-prueba',
  allowedUserId: USER_ID,
  allowedChatId: CHAT_ID,
  timeoutMs: 1_000,
  maxResponseBytes: 65_536,
  pollTimeoutSeconds: 1,
};

const LIMITS = {
  maxRequestsPerDay: 100,
  maxInputTokensPerCall: 2000,
  maxOutputTokensPerCall: 500,
  maxCostMicroUsdPerCall: 5000,
  dailyBudgetMicroUsd: 200000,
};

function messageUpdate(updateId: number, text: string): TelegramUpdate {
  const message: TelegramMessage = {
    chatId: String(CHAT_ID),
    chatType: 'private',
    userId: String(USER_ID),
    isBot: false,
    text,
    receivedAt: RECEIVED_AT,
  };
  return { updateId, message };
}

/** Pulsacion de un boton del mensaje del bot con ese id. */
function callbackUpdate(updateId: number, messageId: number, data: string): TelegramUpdate {
  return {
    updateId,
    message: null,
    callback: {
      callbackId: `cb-${updateId}`,
      data,
      chatId: String(CHAT_ID),
      chatType: 'private',
      userId: String(USER_ID),
      isBot: false,
      messageId,
      inline: false,
      receivedAt: RECEIVED_AT,
    },
  };
}

describe('Telegram: confirmar y descartar con botones', () => {
  let database: TempDatabase;
  let client: FakeTelegramClient;
  let telegram: TelegramService;
  let ves: Account;

  beforeEach(async () => {
    database = await createTempDatabase();
    const accounts = new AccountService(database.dataSource, database.transactions);
    ves = await accounts.add({ name: 'Bolivares', currency: 'VES' });
    client = new FakeTelegramClient();
    telegram = buildService();
  });

  afterEach(async () => {
    await telegram.stop();
    await database.cleanup();
  });

  function buildService(responses?: Operation[]): TelegramService {
    const transactions = new TransactionRunner(database.dataSource);
    const financial = new FinancialService(transactions);
    const capture = new CaptureService(
      database.dataSource,
      transactions,
      financial,
      new FakeInterpreter(
        responses ?? [
          {
            amount: '1500.00',
            currency: 'VES',
            accountId: ves.id,
            kind: 'expense',
            occurredOn: '2026-11-02',
            description: 'Cena',
            debt: null,
          },
          {
            amount: '2000.00',
            currency: 'VES',
            accountId: ves.id,
            kind: 'expense',
            occurredOn: '2026-11-02',
            description: 'Cena',
            debt: null,
          },
        ],
      ),
      new InferenceBudgetService(transactions, LIMITS),
      new DebtService(transactions, financial),
    );
    const commands = new TelegramCommands(
      capture,
      financial,
      new AccountService(database.dataSource, transactions),
      new InferenceBudgetService(transactions, LIMITS),
      LIMITS,
      new BudgetService(transactions, financial),
      new SavingsService(transactions, financial, new GoalService(transactions)),
      new DebtService(transactions, financial),
    );
    return new TelegramService(
      database.dataSource,
      transactions,
      commands,
      capture,
      client,
      SETTINGS,
    );
  }

  it('el prompt ofrece los dos botones y el de confirmar registra el gasto', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    const prompt = client.sent[0]!;
    expect(prompt.text).toContain('Entendi esta operacion');
    expect(prompt.buttons).toEqual([
      [
        { text: 'Confirmar', data: 'cap:confirm' },
        { text: 'Cancelar', data: 'cap:cancel' },
      ],
    ]);
    const promptId = 1001;

    client.enqueue(callbackUpdate(2, promptId, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 2);

    const aviso = client.sent[1]!;
    expect(aviso.text).toContain('Registrado');
    // El aviso de gastos lleva el mismo diagnostico de reservas que la respuesta de
    // texto: la cuenta queda en deficit.
    expect(aviso.text).toContain('ADVERTENCIA: cuenta Bolivares | VES | deficit');
    // El gasto registrado ofrece la correccion, como con el `/confirm` de texto.
    expect(aviso.buttons).toEqual([[{ text: 'Corregir este gasto', data: 'corr:iniciar' }]]);

    const movements = await database.dataSource.getRepository(Movement).find();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      kind: 'expense',
      amountMinor: 150000n,
      currency: 'VES',
      accountId: ves.id,
      occurredOn: '2026-11-02',
      description: 'Cena',
    });
  });

  it('el boton de cancelar descarta el borrador sin registrar nada', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    const promptId = 1001;

    client.enqueue(callbackUpdate(2, promptId, 'cap:cancel'));
    await waitUntil(() => client.sent.length === 2);

    expect(client.sent[1]!.text).toContain('descartada');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
  });

  it('el boton de una version anterior no hace nada y el del prompt vigente si', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    const promptViejo = 1001;

    // El usuario cambia el importe: el prompt nuevo es el vigente.
    client.enqueue(messageUpdate(2, 'Cena 2000 bs'));
    await waitUntil(() => client.sent.length === 2);
    const promptVigente = 1002;

    client.enqueue(callbackUpdate(3, promptViejo, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 3);
    expect(client.sent[2]!.text).toContain('no esta disponible');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);

    client.enqueue(callbackUpdate(4, promptVigente, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 4);
    expect(client.sent[3]!.text).toContain('Registrado');
    const movements = await database.dataSource.getRepository(Movement).find();
    expect(movements).toHaveLength(1);
    expect(movements[0]?.amountMinor).toBe(200000n);
  });

  it('pulsar dos veces el boton de confirmar no duplica el movimiento', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    const promptId = 1001;

    client.enqueue(callbackUpdate(2, promptId, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(await database.dataSource.getRepository(Movement).count()).toBe(1);

    // La misma oferta, pulsada otra vez: el borrador ya no esta vivo.
    client.enqueue(callbackUpdate(3, promptId, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 3);
    expect(client.sent[2]!.text).toContain('no esta disponible');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(1);
  });

  it('un fallo al guardar deja la pulsacion pendiente y el reintento la aplica una sola vez', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    const promptId = 1001;

    // El trigger hace fallar el cierre del evento de la pulsacion (update 2), que es
    // lo que ocurre **despues** de que el dominio haya escrito.
    await database.dataSource.query(
      `CREATE TRIGGER fallo_cierre BEFORE UPDATE ON capture_event
       WHEN OLD.eventId = 'telegram:2'
       BEGIN SELECT RAISE(ABORT, 'fallo de cierre'); END`,
    );
    const avisos = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      client.enqueue(callbackUpdate(2, promptId, 'cap:confirm'));
      await waitUntil(() =>
        avisos.mock.calls.some((call) => String(call[0]).includes('actualizacion 2 de Telegram')),
      );

      // La transaccion se revirtio: no hay movimiento.
      expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
      // La pulsacion sigue pendiente: la bandeja la conserva y no se confirma.
      const inbox = await database.dataSource.getRepository(TelegramInbox).findOneBy({ updateId: 2 });
      expect(inbox?.state).toBe('accepted');
      expect(inbox?.callback).not.toBeNull();
      expect(client.acks.map((ack) => ack.callbackId)).not.toContain('cb-2');
      // Y al usuario no le llega ningun aviso: no se responde lo que no se aplico.
      expect(client.sent).toHaveLength(1);

      // Se quita el trigger: el transporte reintenta **el mismo** evento, sin que el
      // usuario vuelva a pulsar, y el gasto se escribe una sola vez.
      await database.dataSource.query(`DROP TRIGGER fallo_cierre`);
      await waitUntil(() => client.sent.length === 2);
      expect(client.sent[1]!.text).toContain('Registrado');
      expect(client.acks.map((ack) => ack.callbackId)).toContain('cb-2');

      const movements = await database.dataSource.getRepository(Movement).find();
      expect(movements).toHaveLength(1);
      expect(movements[0]?.amountMinor).toBe(150000n);
    } finally {
      avisos.mockRestore();
      await database.dataSource.query(`DROP TRIGGER IF EXISTS fallo_cierre`);
    }
  });

  it('un resumen que la red sustituye no sale con el boton de confirmar', async () => {
    await telegram.stop();
    telegram = buildService([
      {
        amount: '1500.00',
        currency: 'VES',
        accountId: ves.id,
        kind: 'expense',
        occurredOn: '2026-11-02',
        // Una descripcion con datos tecnicos: la red sustituye el resumen entero.
        description: '{"id":"nota"}',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    const aviso = client.sent[0]!;
    // El resumen no llego al chat: se pide escribirlo otra vez y no sale el boton de
    // confirmar. El de cancelar se conserva.
    expect(aviso.text).toContain('Escribe la operacion de nuevo');
    const datos = aviso.buttons.flat().map((button) => button.data);
    expect(datos).not.toContain('cap:confirm');
    expect(datos).toContain('cap:cancel');

    // Lo que se guarda es lo que se envio: el teclado persistido no tiene el confirmar.
    const outbox = await database.dataSource.getRepository(TelegramOutbox).findOneBy({ updateId: 1 });
    expect(outbox?.markup ?? '').not.toContain('cap:confirm');

    // Y una pulsacion de ese boton no se enruta: nunca se mostro.
    client.enqueue(callbackUpdate(2, 1001, 'cap:confirm'));
    await waitUntil(() => client.acks.length === 1);
    expect(client.acks[0]!.text).toContain('no esta disponible');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
  });

  it('una entrega ya guardada sin revisar no sale con el boton de confirmar', async () => {
    // Una entrega guardada antes de este control: su texto aun no esta saneado y su
    // teclado trae el boton de confirmar.
    const resumen = [
      'Entendi esta operacion:',
      '  - importe: 1500.00 VES',
      '  - descripcion: {"id":"nota"}',
    ].join('\n');
    await database.dataSource.query(
      `INSERT INTO telegram_outbox (id, updateId, chatId, userId, text, markup, messageId, state, attempts, nextAttemptAt, lastError, createdAt, updatedAt)
       VALUES ('entrega', 50, '111', '111', ?, ?, NULL, 'pending', 0, 0, NULL, '2026-11-10 00:00:00', '2026-11-10 00:00:00')`,
      [resumen, JSON.stringify([[{ text: 'Confirmar', data: 'cap:confirm' }, { text: 'Cancelar', data: 'cap:cancel' }]])],
    );

    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    const enviado = client.sent[0]!;
    const datos = enviado.buttons.flat().map((button) => button.data);
    expect(datos).not.toContain('cap:confirm');
    expect(datos).toContain('cap:cancel');

    // Y lo guardado es lo enviado: el boton que no salio no queda persistido.
    const outbox = await database.dataSource.getRepository(TelegramOutbox).findOneBy({ updateId: 50 });
    expect(outbox?.state).toBe('sent');
    expect(outbox?.markup ?? '').not.toContain('cap:confirm');
  });

  it('un resumen con una cuenta cuyo nombre se mutila no ofrece confirmar', async () => {
    // Dos cuentas que se confunden: el saneado deja "Caja" donde decia
    // "Caja clave:privada".
    const caja = await new AccountService(database.dataSource, database.transactions).add({
      name: 'Caja',
      currency: 'VES',
    });
    const privada = await new AccountService(database.dataSource, database.transactions).add({
      name: 'Caja clave:privada',
      currency: 'VES',
    });
    await telegram.stop();
    telegram = buildService([
      {
        amount: '1500.00',
        currency: 'VES',
        accountId: privada.id,
        kind: 'expense',
        occurredOn: '2026-11-02',
        description: 'Cena',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    // El resumen mostraria otra cuenta ("Caja"): no sale el boton de confirmar.
    const aviso = client.sent[0]!;
    expect(aviso.text).toContain('Escribe la operacion de nuevo');
    expect(aviso.text).not.toContain('Caja');
    const datos = aviso.buttons.flat().map((button) => button.data);
    expect(datos).not.toContain('cap:confirm');
    expect(datos).toContain('cap:cancel');

    // Y el `/confirm` de texto tampoco aplica: su entrega no tiene boton de
    // confirmar, asi que no hay nada revisado que confirmar.
    client.enqueue(messageUpdate(2, '/confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(client.sent[1]!.text).toContain('No se ha visto el resumen');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
    expect(caja.id).not.toBe(privada.id);
  });

  it('dos cuentas que solo se distinguen por un espacio: el resumen muestra la exacta', async () => {
    // «Caja : chica» y «Caja: chica» son dos cuentas distintas. Normalizar el
    // resumen (quitar el espacio antes de los dos puntos) las deja iguales: el
    // usuario autorizaria una cuenta que no es la suya.
    const accounts = new AccountService(database.dataSource, database.transactions);
    const caja = await accounts.add({ name: 'Caja : chica', currency: 'VES' });
    const otra = await accounts.add({ name: 'Caja: chica', currency: 'VES' });
    await telegram.stop();
    telegram = buildService([
      {
        amount: '1500.00',
        currency: 'VES',
        accountId: caja.id,
        kind: 'expense',
        occurredOn: '2026-11-02',
        description: 'Cena',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    // El resumen sale **tal cual** se reviso: la cuenta elegida, con su nombre
    // exacto (no el de la otra cuenta).
    const resumen = client.sent[0]!;
    expect(resumen.text).toContain('Caja : chica (VES)');
    expect(resumen.text).not.toContain('Caja: chica');
    // Y el boton de confirmar sale: el resumen llego a verse como es.
    expect(resumen.buttons.flat().map((button) => button.data)).toContain('cap:confirm');

    // El boton registra **esa** cuenta.
    client.enqueue(callbackUpdate(2, 1001, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 2);
    const movements = await database.dataSource.getRepository(Movement).find();
    expect(movements).toHaveLength(1);
    expect(movements[0]?.accountId).toBe(caja.id);
    expect(movements[0]?.accountId).not.toBe(otra.id);
  });

  it('la alternativa textual registra la misma cuenta exacta que el boton', async () => {
    const accounts = new AccountService(database.dataSource, database.transactions);
    const caja = await accounts.add({ name: 'Caja : chica', currency: 'VES' });
    const otra = await accounts.add({ name: 'Caja: chica', currency: 'VES' });
    await telegram.stop();
    telegram = buildService([
      {
        amount: '1500.00',
        currency: 'VES',
        accountId: caja.id,
        kind: 'expense',
        occurredOn: '2026-11-02',
        description: 'Cena',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    // El resumen ya se vio, con el nombre exacto de la cuenta.
    expect(client.sent[0]!.text).toContain('Caja : chica (VES)');

    // La alternativa textual: el `/confirm` de texto.
    client.enqueue(messageUpdate(2, '/confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(client.sent[1]!.text).toContain('Registrado');

    const movements = await database.dataSource.getRepository(Movement).find();
    expect(movements).toHaveLength(1);
    expect(movements[0]?.accountId).toBe(caja.id);
    expect(movements[0]?.accountId).not.toBe(otra.id);
  });

  it('un resumen normal se ensena tal cual: la revision es la que se aplica', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    const aviso = client.sent[0]!;
    // El texto sale sin normalizar: la sangria del resumen es la del original.
    expect(aviso.text).toContain('  - cuenta: Bolivares (VES)');
    expect(aviso.text).toContain('Entendi esta operacion');
    expect(aviso.buttons.flat().map((button) => button.data)).toContain('cap:confirm');

    // Lo que se guarda es lo que se envio: el teclado persistido tiene el confirmar.
    const outbox = await database.dataSource.getRepository(TelegramOutbox).findOneBy({ updateId: 1 });
    expect(outbox?.markup ?? '').toContain('cap:confirm');
    expect(outbox?.text ?? '').toContain('  - cuenta: Bolivares (VES)');
  });

  it('un resumen normal ofrece confirmar: la sangria no es contenido perdido', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    const aviso = client.sent[0]!;
    expect(aviso.text).toContain('Entendi esta operacion');
    expect(aviso.text).toContain('Bolivares (VES)');
    expect(aviso.buttons.flat().map((button) => button.data)).toContain('cap:confirm');
  });

  it('el /confirm textual no aplica si el resumen se sustituyo entero', async () => {
    await telegram.stop();
    telegram = buildService([
      {
        amount: '1500.00',
        currency: 'VES',
        accountId: ves.id,
        kind: 'expense',
        occurredOn: '2026-11-02',
        description: '{"id":"nota"}',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);
    expect(client.sent[0]!.text).toContain('Escribe la operacion de nuevo');

    client.enqueue(messageUpdate(2, '/confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(client.sent[1]!.text).toContain('No se ha visto el resumen');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
  });

  it('un gasto y un /confirm en el mismo lote no escriben nada', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    client.enqueue(messageUpdate(2, '/confirm'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 2);

    expect(client.sent[0]!.text).toContain('Entendi esta operacion');
    // El /confirm se atendio antes de que el resumen se entregara: no vio nada.
    expect(client.sent[1]!.text).toContain('No se ha visto el resumen');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);
  });

  it('un /confirm nuevo, con el resumen ya entregado, aplica una sola vez', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    client.enqueue(messageUpdate(2, '/confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(client.sent[1]!.text).toContain('Registrado');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(1);

    // Repetirlo no duplica el movimiento.
    client.enqueue(messageUpdate(3, '/confirm'));
    await waitUntil(() => client.sent.length === 3);
    expect(await database.dataSource.getRepository(Movement).count()).toBe(1);
  });

  it('con la entrega sin guardar todavia, el /confirm no aplica; cuando se guarda, uno nuevo si', async () => {
    // La escritura de la entrega falla: el mensaje sale al chat, pero la entrega no
    // queda guardada como enviada (y no se reenvia).
    await database.dataSource.query(
      `CREATE TRIGGER fallo_entrega BEFORE INSERT ON telegram_history
       WHEN NEW.role = 'bot'
       BEGIN SELECT RAISE(ABORT, 'fallo de entrega'); END`,
    );
    try {
      client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
      await telegram.start();
      await waitUntil(() => client.sent.length === 1);

      // La entrega no esta guardada: no hay evidencia de que el resumen se viera.
      client.enqueue(messageUpdate(2, '/confirm'));
      const events = database.dataSource.getRepository(CaptureEvent);
      const limite = Date.now() + 20_000;
      let reply = await events.findOneBy({ eventId: 'telegram:2', chatId: String(CHAT_ID) });
      while (reply?.state !== 'completed' && Date.now() < limite) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        reply = await events.findOneBy({ eventId: 'telegram:2', chatId: String(CHAT_ID) });
      }
      expect(reply?.reply).toContain('No se ha visto el resumen');
      expect(await database.dataSource.getRepository(Movement).count()).toBe(0);

      // Se arregla la escritura: la entrega se guarda **sin reenviar** el mensaje.
      await database.dataSource.query(`DROP TRIGGER fallo_entrega`);
      const outbox = database.dataSource.getRepository(TelegramOutbox);
      const deadline = Date.now() + 20_000;
      let entrega = await outbox.findOneBy({ updateId: 1 });
      while (entrega?.state !== 'sent' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        entrega = await outbox.findOneBy({ updateId: 1 });
      }
      expect(entrega?.state).toBe('sent');
      // El resumen no se reenvio: solo se guardo su entrega (y salio la respuesta del
      // /confirm que estaba esperando su turno).
      expect(client.sent).toHaveLength(2);
      expect(client.sent[0]?.text).toContain('Entendi esta operacion');

      // Ahora si hay evidencia: un /confirm nuevo aplica.
      client.enqueue(messageUpdate(3, '/confirm'));
      await waitUntil(() => client.sent.length === 3);
      expect(client.sent[2]!.text).toContain('Registrado');
      expect(await database.dataSource.getRepository(Movement).count()).toBe(1);
    } finally {
      await database.dataSource.query(`DROP TRIGGER IF EXISTS fallo_entrega`);
    }
  });

  it('el /confirm de texto sigue funcionando y no se rompe con los botones', async () => {
    client.enqueue(messageUpdate(1, 'Cena 1500 bs'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    client.enqueue(messageUpdate(2, '/confirm'));
    await waitUntil(() => client.sent.length === 2);
    expect(client.sent[1]!.text).toContain('Registrado');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(1);
  });

  it('un gasto incompleto se completa con botones: moneda, cuentas y confirmar', async () => {
    const accounts = new AccountService(database.dataSource, database.transactions);
    // El nombre con espacio antes de los dos puntos sale tal cual.
    const exacta = await accounts.add({ name: 'Caja : chica', currency: 'VES' });
    await telegram.stop();
    telegram = buildService([
      {
        amount: '20.00',
        currency: null,
        accountId: null,
        kind: 'expense',
        occurredOn: '2026-11-02',
        description: 'Cafe',
        debt: null,
      },
    ]);

    client.enqueue(messageUpdate(1, 'gasto 20 cafe'));
    await telegram.start();
    await waitUntil(() => client.sent.length === 1);

    // 1. Falta la moneda: el prompt ofrece las monedas soportadas.
    const promptMoneda = client.sent[0]!;
    expect(promptMoneda.buttons).toEqual([
      [{ text: 'VES', data: 'cap:moneda:0' }],
      [{ text: 'USD', data: 'cap:moneda:1' }],
      [{ text: 'USDT', data: 'cap:moneda:2' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);

    // 2. Eligiendo VES: ahora faltan las cuentas, y solo las de VES.
    client.enqueue(callbackUpdate(2, 1001, 'cap:moneda:0'));
    await waitUntil(() => client.sent.length === 2);
    const promptCuentas = client.sent[1]!;
    expect(promptCuentas.buttons).toEqual([
      [{ text: 'Bolivares', data: 'cap:cuenta:0' }],
      [{ text: 'Caja : chica', data: 'cap:cuenta:1' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    // Elegir no registra nada.
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);

    // 3. Eligiendo la cuenta: el resumen nuevo, con su boton de confirmar.
    client.enqueue(callbackUpdate(3, 1002, 'cap:cuenta:1'));
    await waitUntil(() => client.sent.length === 3);
    const resumen = client.sent[2]!;
    expect(resumen.text).toContain('Caja : chica (VES)');
    expect(resumen.buttons.flat().map((button) => button.data)).toContain('cap:confirm');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);

    // 4. El boton del prompt anterior ya no vale: no muta nada.
    client.enqueue(callbackUpdate(4, 1001, 'cap:moneda:1'));
    await waitUntil(() => client.sent.length === 4);
    expect(client.sent[3]!.text).toContain('no esta disponible');
    expect(await database.dataSource.getRepository(Movement).count()).toBe(0);

    // 5. Confirmar: ahora si se registra, con la cuenta elegida.
    client.enqueue(callbackUpdate(5, 1003, 'cap:confirm'));
    await waitUntil(() => client.sent.length === 5);
    expect(client.sent[4]!.text).toContain('Registrado');
    const movements = await database.dataSource.getRepository(Movement).find();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      kind: 'expense',
      amountMinor: 2000n,
      currency: 'VES',
      accountId: exacta.id,
      occurredOn: '2026-11-02',
      description: 'Cafe',
    });
  });
});
