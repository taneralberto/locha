import { Account } from '../src/accounts/account.entity';
import { AccountService } from '../src/accounts/account.service';
import { Capture } from '../src/capture/capture.entity';
import { CaptureEvent } from '../src/capture/capture-event.entity';
import { CaptureService } from '../src/capture/capture.service';
import { InferenceBudgetService } from '../src/capture/inference-budget.service';
import { DraftAction } from '../src/capture/draft-prompt';
import { AiLimits } from '../src/config/configuration';
import { TransactionRunner } from '../src/data/transaction.runner';
import { DebtService } from '../src/debts/debt.service';
import { Debt } from '../src/debts/debt.entity';
import { DebtPayment } from '../src/debts/debt-payment.entity';
import { FinancialService } from '../src/financial/financial.service';
import { Movement } from '../src/financial/movement.entity';
import { Operation } from '../src/interpreter/operation.schema';
import { FakeInterpreter } from './helpers/fake-interpreter';
import { createTempDatabase, TempDatabase } from './helpers/temp-database';

const CHAT_ID = 'chat-1';
const OTHER_CHAT_ID = 'chat-2';
const RECEIVED_AT = '2026-11-10T20:00:00.000Z';
const LIMITS: AiLimits = {
  maxRequestsPerDay: 100,
  maxInputTokensPerCall: 2000,
  maxOutputTokensPerCall: 500,
  maxCostMicroUsdPerCall: 5000,
  dailyBudgetMicroUsd: 200000,
};

/** Datos de deuda del modelo: todos en null salvo lo que se declare. */
function debtData(overrides: Partial<NonNullable<Operation['debt']>> = {}) {
  return {
    direction: null,
    counterparty: null,
    debtId: null,
    settlementMode: null,
    status: null,
    queryDetail: null,
    ...overrides,
  };
}

/** Operacion del modelo. */
function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    amount: null,
    currency: null,
    accountId: null,
    kind: 'expense',
    occurredOn: null,
    description: null,
    debt: debtData(),
    ...overrides,
  };
}

describe('CaptureService: botones de confirmar y cancelar en los prompts', () => {
  let database: TempDatabase;
  let service: CaptureService;
  let interpreter: FakeInterpreter;
  let financial: FinancialService;
  let debts: DebtService;
  let ves: Account;
  let usd: Account;

  beforeEach(async () => {
    database = await createTempDatabase();
    const accounts = new AccountService(database.dataSource, database.transactions);
    ves = await accounts.add({ name: 'Bolivares', currency: 'VES' });
    usd = await accounts.add({ name: 'Efectivo USD', currency: 'USD' });
    await accounts.add({ name: 'Binance', currency: 'USDT' });
    const transactions = new TransactionRunner(database.dataSource);
    financial = new FinancialService(transactions);
    debts = new DebtService(transactions, financial);
    interpreter = new FakeInterpreter([]);
    service = new CaptureService(
      database.dataSource,
      transactions,
      financial,
      interpreter,
      new InferenceBudgetService(transactions, LIMITS),
      debts,
    );
  });

  afterEach(async () => {
    await database.cleanup();
  });

  /** Envia un mensaje y deja el borrador que produce. */
  async function capturar(
    eventId: string,
    text: string,
    chatId = CHAT_ID,
    overrides: Partial<Operation> = {},
  ): Promise<void> {
    interpreter.responses.push(
      operation({
        amount: '1500.00',
        currency: 'VES',
        accountId: ves.id,
        occurredOn: '2026-11-02',
        description: 'Cena',
        ...overrides,
      }),
    );
    await service.handle({ eventId, chatId, text, receivedAt: RECEIVED_AT });
  }

  /** Pulsa un boton del prompt indicado. */
  async function pulsar(
    promptEventId: string,
    action: DraftAction,
    eventId: string,
    chatId = CHAT_ID,
  ): Promise<{ reply: string | null; buttons: { text: string; data: string }[][] }> {
    const result = await service.applyDraftAction({
      originEventId: promptEventId,
      eventId,
      chatId,
      userId: '111',
      action,
    });
    return { reply: result.reply, buttons: result.buttons };
  }

  async function movimientos(): Promise<Movement[]> {
    return database.dataSource.getRepository(Movement).find();
  }

  async function borrador(chatId = CHAT_ID): Promise<Capture | null> {
    const rows = await database.dataSource.getRepository(Capture).find({ where: { chatId } });
    return rows.find((row) => row.state === 'awaiting_details' || row.state === 'awaiting_confirmation') ?? null;
  }

  it('un borrador completo ofrece confirmar y cancelar', async () => {
    await capturar('e1', 'Cena 1500 bs');

    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [
        { text: 'Confirmar', data: 'cap:confirm' },
        { text: 'Cancelar', data: 'cap:cancel' },
      ],
    ]);
  });

  it('el boton de confirmar registra el importe original una sola vez', async () => {
    await capturar('e1', 'Cena 1500 bs');

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');

    expect(resultado.reply).toContain('Registrado');
    expect(resultado.reply).toContain('1500.00 VES');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'expense',
      amountMinor: 150000n,
      currency: 'VES',
      accountId: ves.id,
      occurredOn: '2026-11-02',
      description: 'Cena',
    });
    // La oferta de corregir sale con la respuesta, como con el `/confirm` de texto.
    expect(resultado.buttons).toEqual([[{ text: 'Corregir este gasto', data: 'corr:iniciar' }]]);
    // El borrador queda registrado y ya no admite pulsaciones.
    expect(await borrador()).toBeNull();
  });

  it('el boton de cancelar descarta el borrador sin registrar nada', async () => {
    await capturar('e1', 'Cena 1500 bs');

    const resultado = await pulsar('e1', { type: 'cancel' }, 'b1');

    expect(resultado.reply).toContain('descartada');
    expect(resultado.buttons).toEqual([]);
    expect(await movimientos()).toHaveLength(0);
    const draft = await database.dataSource.getRepository(Capture).findOneBy({ chatId: CHAT_ID });
    expect(draft?.state).toBe('cancelled');
  });

  it('un borrador incompleto ofrece elegir y descartar, pero nunca confirmar', async () => {
    await capturar('e1', 'Cena 1500 bs', CHAT_ID, { amount: null, accountId: null });

    // Sin resumen no hay boton de confirmar: solo elegir la cuenta que falta y
    // descartar.
    const botones = await service.deliveryButtons('e1', CHAT_ID);
    const datos = botones.flat().map((button) => button.data);
    expect(datos).not.toContain('cap:confirm');
    expect(datos).toContain('cap:cancel');
    expect(datos).toContain('cap:cuenta:0');
    // El boton de confirmar no existe en ese prompt: si se pulsa, no hace nada.
    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(resultado.reply).toContain('no esta disponible');
    expect(await movimientos()).toHaveLength(0);
    // El de cancelar si vale.
    const descartado = await pulsar('e1', { type: 'cancel' }, 'b2');
    expect(descartado.reply).toContain('descartada');
  });

  it('el boton de una version anterior no confirma el borrador actual', async () => {
    await capturar('e1', 'Cena 1500 bs');
    // El usuario cambia el importe: el prompt nuevo es el vigente.
    await capturar('e2', 'Cena 2000 bs', CHAT_ID, { amount: '2000.00' });

    const viejo = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(viejo.reply).toContain('no esta disponible');
    expect(await movimientos()).toHaveLength(0);

    // El boton viejo de cancelar tampoco toca el borrador actual.
    const viejoCancelar = await pulsar('e1', { type: 'cancel' }, 'b2');
    expect(viejoCancelar.reply).toContain('no esta disponible');
    expect(await borrador()).not.toBeNull();

    // El del prompt vigente si vale, y registra el importe nuevo.
    const actual = await pulsar('e2', { type: 'confirm' }, 'b3');
    expect(actual.reply).toContain('Registrado');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amountMinor).toBe(200000n);
  });

  it('el boton de un borrador ya registrado no afecta al borrador nuevo', async () => {
    await capturar('e1', 'Cena 1500 bs');
    await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(await movimientos()).toHaveLength(1);

    // Una operacion nueva: es **otro** borrador (otra fila), con su prompt.
    await capturar('e2', 'Cena 2000 bs', CHAT_ID, { amount: '2000.00' });
    const filas = await database.dataSource.getRepository(Capture).find({ where: { chatId: CHAT_ID } });
    expect(filas).toHaveLength(2);

    // El boton del borrador viejo no toca el nuevo.
    const viejo = await pulsar('e1', { type: 'confirm' }, 'b2');
    expect(viejo.reply).toContain('no esta disponible');
    expect(await movimientos()).toHaveLength(1);
    expect(await borrador()).not.toBeNull();

    // El del nuevo si vale.
    const actual = await pulsar('e2', { type: 'confirm' }, 'b3');
    expect(actual.reply).toContain('Registrado');
    const rows = await movimientos();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.amountMinor).sort()).toEqual([150000n, 200000n]);
  });

  it('el boton de otro chat no toca el borrador de este', async () => {
    await capturar('e1', 'Cena 1500 bs');
    await capturar('e2', 'Cena 1500 bs', OTHER_CHAT_ID);

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1', OTHER_CHAT_ID);

    expect(resultado.reply).toContain('no esta disponible');
    expect(await movimientos()).toHaveLength(0);
    expect(await borrador(CHAT_ID)).not.toBeNull();
    expect(await borrador(OTHER_CHAT_ID)).not.toBeNull();
  });

  it('el mismo evento repetido reproduce la respuesta y no duplica el movimiento', async () => {
    await capturar('e1', 'Cena 1500 bs');

    const primera = await pulsar('e1', { type: 'confirm' }, 'b1');
    const segunda = await pulsar('e1', { type: 'confirm' }, 'b1');

    expect(segunda.reply).toBe(primera.reply);
    expect(segunda.buttons).toEqual(primera.buttons);
    expect(await movimientos()).toHaveLength(1);
  });

  it('un fallo al guardar revierte todo y el reintento del mismo evento registra una sola vez', async () => {
    await capturar('e1', 'Cena 1500 bs');
    // El trigger hace fallar el cierre del evento de la pulsacion: lo que ocurre
    // **despues** de que el dominio haya escrito.
    await database.dataSource.query(
      `CREATE TRIGGER fallo_cierre BEFORE UPDATE ON capture_event
       WHEN OLD.eventId = 'b1'
       BEGIN SELECT RAISE(ABORT, 'fallo de cierre'); END`,
    );

    await expect(pulsar('e1', { type: 'confirm' }, 'b1')).rejects.toThrow();

    // La transaccion se revirtio: no hay movimiento y el borrador sigue vivo.
    expect(await movimientos()).toHaveLength(0);
    expect(await borrador()).not.toBeNull();

    // Se quita el trigger y se reintenta **el mismo** evento: se escribe una sola vez.
    await database.dataSource.query(`DROP TRIGGER fallo_cierre`);
    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(resultado.reply).toContain('Registrado');
    expect(await movimientos()).toHaveLength(1);
  });

  it('un ingreso no ofrece correccion pero si se registra con el boton', async () => {
    await capturar('e1', 'Cobro 20 dolares', CHAT_ID, {
      kind: 'income',
      amount: '20.00',
      currency: 'USD',
      accountId: usd.id,
    });

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(resultado.reply).toContain('Registrado');
    expect(resultado.buttons).toEqual([]);
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('income');
  });

  it('una deuda se crea con el boton de confirmar sin mover dinero', async () => {
    await capturar('e1', 'le debo 8 dolares a Carmen', CHAT_ID, {
      kind: 'debt_create',
      amount: '8.00',
      currency: 'USD',
      accountId: null,
      debt: debtData({ direction: 'payable', counterparty: 'Carmen' }),
    });

    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [
        { text: 'Confirmar', data: 'cap:confirm' },
        { text: 'Cancelar', data: 'cap:cancel' },
      ],
    ]);

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(resultado.reply).toContain('deuda');
    // Crear una deuda no mueve dinero.
    expect(await movimientos()).toHaveLength(0);
    const rows = await database.dataSource.getRepository(Debt).find();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ counterparty: 'Carmen', currency: 'USD', principalMinor: 800n });
  });

  it('un pago de deuda con el boton deja la deuda pagada y el movimiento ligado', async () => {
    const creada = await debts.create({
      sourceKey: 'deuda:1',
      direction: 'payable',
      counterparty: 'Carmen',
      money: { currency: 'USD', minor: 1000n },
      occurredOn: '2026-11-01',
    });
    await capturar('e1', 'le pagué 3 dólares a Carmen', CHAT_ID, {
      kind: 'debt_settle',
      amount: '3.00',
      currency: 'USD',
      accountId: usd.id,
      debt: debtData({ direction: 'payable', counterparty: 'Carmen', settlementMode: 'partial' }),
    });

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(resultado.reply).toContain('Registrado: pago de 3.00 USD');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'expense', amountMinor: 300n, currency: 'USD' });
    expect(await database.dataSource.getRepository(DebtPayment).count()).toBe(1);
    expect(await debts.get(creada.debt.id)).toMatchObject({
      paidMinor: 300n,
      outstandingMinor: 700n,
      status: 'partial',
    });
  });

  it('un pago rechazado por saldo cambiado deja el borrador sin resumen y el boton viejo inerte', async () => {
    const creada = await debts.create({
      sourceKey: 'deuda:saldo',
      direction: 'payable',
      counterparty: 'Carmen',
      money: { currency: 'USD', minor: 1000n },
      occurredOn: '2026-11-01',
    });
    await capturar('e1', 'le pagué 3 dólares a Carmen', CHAT_ID, {
      kind: 'debt_settle',
      amount: '3.00',
      currency: 'USD',
      accountId: usd.id,
      debt: debtData({ direction: 'payable', counterparty: 'Carmen', settlementMode: 'partial' }),
    });

    // Otro pago cambia el pendiente: el resumen congelado ya no vale.
    const otro = await debts.settle({
      sourceKey: 'otro',
      debtId: creada.debt.id,
      accountId: usd.id,
      money: { currency: 'USD', minor: 100n },
      occurredOn: '2026-11-05',
      expectedOutstandingMinor: 1000n,
    });

    const rechazo = await pulsar('e1', { type: 'confirm' }, 'b1');

    expect(rechazo.reply).toContain('el pendiente de la deuda cambio');
    // El borrador deja de ser confirmable: el rechazo es su prompt nuevo.
    const draft = await database.dataSource.getRepository(Capture).findOneBy({ chatId: CHAT_ID });
    expect(draft?.state).toBe('awaiting_details');
    const promptViejo = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(draft?.promptEventId).not.toBe(promptViejo?.id);
    expect(await movimientos()).toHaveLength(1); // solo el otro pago

    // El saldo vuelve al esperado: el resumen viejo **no** vuelve a valer.
    await financial.voidMovement({
      sourceKey: 'anular',
      movementId: otro.movement.id,
      expectedRevision: 0,
      reason: 'Me equivoque',
    });
    expect((await debts.get(creada.debt.id)).outstandingMinor).toBe(1000n);

    const viejo = await pulsar('e1', { type: 'confirm' }, 'b2');
    expect(viejo.reply).toContain('no esta disponible');
    expect(await movimientos()).toHaveLength(1);
    expect(await database.dataSource.getRepository(DebtPayment).count()).toBe(1);

    // El replay del rechazo reproduce su respuesta y no escribe nada.
    const replay = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(replay.reply).toBe(rechazo.reply);
    expect(await movimientos()).toHaveLength(1);

    // Y el `/confirm` de texto no aplica sin un resumen vigente.
    const textual = await service.handle({
      eventId: 'e9',
      chatId: CHAT_ID,
      text: '/confirm',
      receivedAt: RECEIVED_AT,
    });
    expect(textual.reply).toContain('no tiene un resumen vigente');
    expect(await movimientos()).toHaveLength(1);
  });

  it('un pago total rechazado revoca la autorizacion del pago total', async () => {
    const creada = await debts.create({
      sourceKey: 'deuda:total',
      direction: 'payable',
      counterparty: 'Carmen',
      money: { currency: 'USD', minor: 1000n },
      occurredOn: '2026-11-01',
    });
    await capturar('e1', 'ya le pagué todo a Carmen desde la cuenta Efectivo USD', CHAT_ID, {
      kind: 'debt_settle',
      amount: null,
      currency: 'USD',
      accountId: usd.id,
      debt: debtData({ direction: 'payable', counterparty: 'Carmen', settlementMode: 'full' }),
    });
    const antes = await borrador();
    expect(antes?.debtPayload).toContain('"settlementMode":"full"');

    await debts.settle({
      sourceKey: 'otro',
      debtId: creada.debt.id,
      accountId: usd.id,
      money: { currency: 'USD', minor: 100n },
      occurredOn: '2026-11-05',
      expectedOutstandingMinor: 1000n,
    });

    const rechazo = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(rechazo.reply).toContain('el pendiente de la deuda cambio');

    // El permiso de pago total queda revocado: no se puede volver a pagar todo sin
    // que el usuario lo pida otra vez.
    const draft = await database.dataSource.getRepository(Capture).findOneBy({ chatId: CHAT_ID });
    const payload = JSON.parse(draft?.debtPayload ?? '{}') as Record<string, unknown>;
    expect(payload.settlementMode).toBeNull();
    expect(payload.fullIntent).toBe(false);
    expect(draft?.amount).toBeNull();
  });

  it('un borrador sin cuenta valida deja de ser confirmable y su cancelar sigue valiendo', async () => {
    await capturar('e1', 'Cena 1500 bs');
    // La cuenta se desactiva: el resumen ya no vale.
    await database.dataSource.getRepository(Account).update({ id: ves.id }, { active: false });

    const rechazo = await pulsar('e1', { type: 'confirm' }, 'b1');
    expect(rechazo.reply).toContain('Faltan datos para registrar la operacion');
    expect(await movimientos()).toHaveLength(0);
    // El borrador sigue vivo, pero sin resumen: el boton de confirmar viejo no vale.
    const viejo = await pulsar('e1', { type: 'confirm' }, 'b2');
    expect(viejo.reply).toContain('no esta disponible');
    // Y el cancelar del prompt nuevo (el del rechazo) si vale.
    const cancelar = await pulsar('b1', { type: 'cancel' }, 'b3');
    expect(cancelar.reply).toContain('descartada');
  });

  it('un borrador de deuda con el pendiente roto no se registra ni se reintenta para siempre', async () => {
    await debts.create({
      sourceKey: 'deuda:rota',
      direction: 'payable',
      counterparty: 'Carmen',
      money: { currency: 'USD', minor: 1000n },
      occurredOn: '2026-11-01',
    });
    await capturar('e1', 'le pagué 3 dólares a Carmen', CHAT_ID, {
      kind: 'debt_settle',
      amount: '3.00',
      currency: 'USD',
      accountId: usd.id,
      debt: debtData({ direction: 'payable', counterparty: 'Carmen', settlementMode: 'partial' }),
    });
    // El pendiente congelado deja de ser un numero: el borrador esta roto.
    const draft = await borrador();
    expect(draft).not.toBeNull();
    const payload = JSON.parse(draft?.debtPayload ?? '{}') as Record<string, unknown>;
    payload.expectedOutstandingMinor = 'no-es-un-numero';
    await database.dataSource
      .getRepository(Capture)
      .update({ id: draft!.id }, { debtPayload: JSON.stringify(payload) });

    const resultado = await pulsar('e1', { type: 'confirm' }, 'b1');

    expect(resultado.reply).toContain('No se pudo leer el borrador');
    expect(await movimientos()).toHaveLength(0);
    expect(await database.dataSource.getRepository(DebtPayment).count()).toBe(0);
  });

  it('el /confirm y el /cancel de texto siguen funcionando', async () => {
    await capturar('e1', 'Cena 1500 bs');

    const confirmado = await service.handle({
      eventId: 'e2',
      chatId: CHAT_ID,
      text: '/confirm',
      receivedAt: RECEIVED_AT,
    });
    expect(confirmado.captureState).toBe('registered');
    expect(await movimientos()).toHaveLength(1);
    // El aviso de gasto registrado ofrece la correccion, como siempre.
    expect(await service.deliveryButtons('e2', CHAT_ID)).toEqual([
      [{ text: 'Corregir este gasto', data: 'corr:iniciar' }],
    ]);

    await capturar('e3', 'Cena 1500 bs');
    const cancelado = await service.handle({
      eventId: 'e4',
      chatId: CHAT_ID,
      text: '/cancel',
      receivedAt: RECEIVED_AT,
    });
    expect(cancelado.captureState).toBe('cancelled');
    expect(await movimientos()).toHaveLength(1);
  });

  it('el prompt guardado lleva el puntero al evento vigente', async () => {
    await capturar('e1', 'Cena 1500 bs');

    const prompt = await database.dataSource.getRepository(CaptureEvent).findOneBy({
      eventId: 'e1',
      chatId: CHAT_ID,
    });
    const draft = await borrador();
    expect(draft?.promptEventId).toBe(prompt?.id);
    expect(draft?.sourceKey).not.toBe(prompt?.id);
  });
});
