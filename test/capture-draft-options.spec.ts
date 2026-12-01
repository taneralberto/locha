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
import { FinancialService } from '../src/financial/financial.service';
import { Movement } from '../src/financial/movement.entity';
import { Operation } from '../src/interpreter/operation.schema';
import { FakeInterpreter } from './helpers/fake-interpreter';
import { createTempDatabase, TempDatabase } from './helpers/temp-database';

const CHAT_ID = 'chat-1';
const RECEIVED_AT = '2026-11-10T20:00:00.000Z';
const LIMITS: AiLimits = {
  maxRequestsPerDay: 100,
  maxInputTokensPerCall: 2000,
  maxOutputTokensPerCall: 500,
  maxCostMicroUsdPerCall: 5000,
  dailyBudgetMicroUsd: 200000,
};

type Buttons = { text: string; data: string }[][];

describe('CaptureService: elegir moneda y cuenta con botones', () => {
  let database: TempDatabase;
  let service: CaptureService;
  let interpreter: FakeInterpreter;
  let accounts: AccountService;
  let ves: Account;
  let caja: Account;
  let usd: Account;
  let usdt: Account;

  beforeEach(async () => {
    database = await createTempDatabase();
    accounts = new AccountService(database.dataSource, database.transactions);
    ves = await accounts.add({ name: 'Bolivares', currency: 'VES' });
    caja = await accounts.add({ name: 'Caja', currency: 'VES' });
    usd = await accounts.add({ name: 'Efectivo USD', currency: 'USD' });
    usdt = await accounts.add({ name: 'Binance', currency: 'USDT' });
    const transactions = new TransactionRunner(database.dataSource);
    const financial = new FinancialService(transactions);
    interpreter = new FakeInterpreter([]);
    service = new CaptureService(
      database.dataSource,
      transactions,
      financial,
      interpreter,
      new InferenceBudgetService(transactions, LIMITS),
      new DebtService(transactions, financial),
    );
  });

  afterEach(async () => {
    await database.cleanup();
  });

  /** Envia un mensaje y deja el borrador que produce. */
  async function capturar(
    eventId: string,
    text: string,
    overrides: Partial<Operation> = {},
  ): Promise<void> {
    interpreter.responses.push({
      amount: '20.00',
      currency: null,
      accountId: null,
      kind: 'expense',
      occurredOn: '2026-11-02',
      description: 'Cafe',
      debt: null,
      ...overrides,
    });
    await service.handle({ eventId, chatId: CHAT_ID, text, receivedAt: RECEIVED_AT });
  }

  /** Pulsa un boton del prompt indicado. */
  async function pulsar(
    promptEventId: string,
    action: DraftAction,
    eventId: string,
  ): Promise<{ reply: string | null; buttons: Buttons }> {
    const result = await service.applyDraftAction({
      originEventId: promptEventId,
      eventId,
      chatId: CHAT_ID,
      userId: '111',
      action,
    });
    return { reply: result.reply, buttons: result.buttons };
  }

  async function movimientos(): Promise<Movement[]> {
    return database.dataSource.getRepository(Movement).find();
  }

  async function borrador(): Promise<Capture | null> {
    const rows = await database.dataSource.getRepository(Capture).find({ where: { chatId: CHAT_ID } });
    return rows.find((row) => row.state === 'awaiting_details' || row.state === 'awaiting_confirmation') ?? null;
  }

  it('un gasto incompleto pasa por moneda, cuentas y resumen antes de registrar', async () => {
    await capturar('e1', 'gasto 20 cafe');

    // 1. Falta la moneda: el prompt ofrece las monedas soportadas y nada mas.
    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'VES', data: 'cap:moneda:0' }],
      [{ text: 'USD', data: 'cap:moneda:1' }],
      [{ text: 'USDT', data: 'cap:moneda:2' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    expect(await movimientos()).toHaveLength(0);

    // 2. Eligiendo USD: ahora faltan las cuentas, y solo las de USD.
    const moneda = await pulsar('e1', { type: 'currency', index: 1 }, 'b1');
    expect(moneda.reply).toContain('falta la cuenta');
    expect(moneda.buttons).toEqual([
      [{ text: 'Efectivo USD', data: 'cap:cuenta:0' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    expect(await movimientos()).toHaveLength(0);

    // 3. Eligiendo la cuenta: el resumen nuevo, con su boton de confirmar.
    const cuenta = await pulsar('b1', { type: 'account', index: 0 }, 'b2');
    expect(cuenta.reply).toContain('Entendi esta operacion');
    expect(cuenta.reply).toContain('Efectivo USD (USD)');
    expect(cuenta.reply).toContain('2026-11-02');
    expect(cuenta.reply).toContain('Cafe');
    expect(cuenta.buttons).toEqual([
      [
        { text: 'Confirmar', data: 'cap:confirm' },
        { text: 'Cancelar', data: 'cap:cancel' },
      ],
    ]);
    // Elegir no registra nada: solo el resumen lo hace.
    expect(await movimientos()).toHaveLength(0);

    // 4. Confirmar: ahora si se registra, con lo que se eligio.
    const confirmado = await pulsar('b2', { type: 'confirm' }, 'b3');
    expect(confirmado.reply).toContain('Registrado');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'expense',
      amountMinor: 2000n,
      currency: 'USD',
      accountId: usd.id,
      occurredOn: '2026-11-02',
      description: 'Cafe',
    });
  });

  it('la lista de cuentas es la foto del prompt: una cuenta posterior no la cambia', async () => {
    await capturar('e1', 'gasto 20 cafe', { currency: 'VES' });

    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'Bolivares', data: 'cap:cuenta:0' }],
      [{ text: 'Caja', data: 'cap:cuenta:1' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);

    // Una cuenta nueva despues del prompt: la lista guardada no cambia.
    await accounts.add({ name: 'Nueva', currency: 'VES' });

    const elegido = await pulsar('e1', { type: 'account', index: 0 }, 'b1');
    expect(elegido.reply).toContain('Bolivares (VES)');
    expect(elegido.reply).not.toContain('Nueva');
    expect((await borrador())?.accountId).toBe(ves.id);
    expect(await movimientos()).toHaveLength(0);
  });

  it('una cuenta que se retira ya no sirve: se ofrecen las alternativas actuales', async () => {
    await capturar('e1', 'gasto 20 cafe', { currency: 'VES' });

    // 'Caja' se desactiva: la opcion que se ofrecio ya no sirve.
    await database.dataSource.getRepository(Account).update({ id: caja.id }, { active: false });

    const resultado = await pulsar('e1', { type: 'account', index: 1 }, 'b1');
    expect(resultado.reply).toContain('ya no esta disponible');
    // Se ofrece la cuenta que queda, no la retirada.
    expect(resultado.buttons).toEqual([
      [{ text: 'Bolivares', data: 'cap:cuenta:0' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    // El borrador sigue sin cuenta: no se registro nada.
    expect((await borrador())?.accountId).toBeNull();
    expect(await movimientos()).toHaveLength(0);
  });

  it('si no queda ninguna cuenta compatible, solo hay texto y descartar', async () => {
    await capturar('e1', 'gasto 20 cafe', { currency: 'USD' });

    await database.dataSource.getRepository(Account).update({ id: usd.id }, { active: false });

    const resultado = await pulsar('e1', { type: 'account', index: 0 }, 'b1');
    expect(resultado.reply).toContain('No hay ninguna cuenta activa en USD');
    expect(resultado.buttons).toEqual([[{ text: 'Cancelar', data: 'cap:cancel' }]]);
    expect((await borrador())?.accountId).toBeNull();
    expect(await movimientos()).toHaveLength(0);
  });

  it('un boton de otra version o un indice invalido no muta el borrador', async () => {
    await capturar('e1', 'gasto 20 cafe');
    const moneda = await pulsar('e1', { type: 'currency', index: 1 }, 'b1');

    // El boton del prompt viejo ya no vale: no cambia ni la moneda ni la cuenta.
    const viejo = await pulsar('e1', { type: 'currency', index: 0 }, 'b2');
    expect(viejo.reply).toContain('no esta disponible');
    expect((await borrador())?.currency).toBe('USD');
    expect((await borrador())?.accountId).toBeNull();

    // Un indice que no existe en la lista guardada tampoco.
    const invalido = await pulsar('b1', { type: 'account', index: 7 }, 'b3');
    expect(invalido.reply).toContain('no esta disponible');
    expect((await borrador())?.accountId).toBeNull();
    expect(await movimientos()).toHaveLength(0);

    // El boton del prompt vigente sigue valiendo.
    const cuenta = await pulsar('b1', { type: 'account', index: 0 }, 'b4');
    expect(cuenta.reply).toContain('Efectivo USD (USD)');

    // Y el mismo evento repetido reproduce su respuesta: no duplica nada.
    const replay = await pulsar('e1', { type: 'currency', index: 1 }, 'b1');
    expect(replay.reply).toBe(moneda.reply);
    expect(replay.buttons).toEqual(moneda.buttons);
    expect(await movimientos()).toHaveLength(0);
  });

  it('la escala de la moneda se conserva: USDT con seis decimales no se redondea', async () => {
    await capturar('e1', 'gasto 20 cafe', { amount: '20.123456' });

    await pulsar('e1', { type: 'currency', index: 2 }, 'b1');
    const cuenta = await pulsar('b1', { type: 'account', index: 0 }, 'b2');
    expect(cuenta.reply).toContain('20.123456 USDT');

    const confirmado = await pulsar('b2', { type: 'confirm' }, 'b3');
    expect(confirmado.reply).toContain('Registrado');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amountMinor: 20123456n, currency: 'USDT', accountId: usdt.id });
  });

  it('un importe que no cabe en la moneda no se redondea: no hay resumen', async () => {
    await capturar('e1', 'gasto 20 cafe', { amount: '20.123456' });

    // USD tiene dos decimales: el importe no cabe y no se redondea.
    await pulsar('e1', { type: 'currency', index: 1 }, 'b1');
    const cuenta = await pulsar('b1', { type: 'account', index: 0 }, 'b2');
    expect(cuenta.reply).toContain('decimales');
    expect(cuenta.reply).toContain('no se redondea');
    // Sin resumen no hay boton de confirmar: no se puede registrar todavia.
    expect(cuenta.buttons.flat().map((button) => button.data)).not.toContain('cap:confirm');
    expect(await movimientos()).toHaveLength(0);
  });

  it('la moneda que escribio la persona no se cambia para forzar una cuenta', async () => {
    // Solo queda una cuenta en VES: la cuenta de USD ya no esta activa.
    await database.dataSource.getRepository(Account).update({ id: usd.id }, { active: false });
    await database.dataSource.getRepository(Account).update({ id: usdt.id }, { active: false });

    await capturar('e1', 'gasto 20 cafe', { currency: 'USD' });

    // No se ofrece cambiar la moneda ni una cuenta de otra moneda.
    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    const evento = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(evento?.reply).toContain('No hay ninguna cuenta activa en USD');
    expect(evento?.reply).not.toContain('Bolivares');
    expect((await borrador())?.currency).toBe('USD');
    expect(await movimientos()).toHaveLength(0);
  });

  it('una interpretacion que no se entiende no ofrece opciones: el borrador no resucita', async () => {
    await capturar('e1', 'gasto 20 cafe', { kind: 'unclear' });

    // El texto pide rehacer la operacion: no hay ningun boton accionable.
    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    const evento = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(evento?.reply).toContain('No pude identificar una sola operacion');
    expect(await movimientos()).toHaveLength(0);
  });

  it('un nombre que se mutilaria no se ofrece, y el nombre exacto si', async () => {
    // 'Caja clave:privada' se mutilaria al salir: no se ofrece ni se lista.
    await accounts.add({ name: 'Caja clave:privada', currency: 'VES' });
    // 'Caja : chica' sale tal cual: se ofrece con su nombre exacto.
    await accounts.add({ name: 'Caja : chica', currency: 'VES' });

    await capturar('e1', 'gasto 20 cafe', { currency: 'VES' });

    const botones = await service.deliveryButtons('e1', CHAT_ID);
    const textos = botones.flat().map((button) => button.text);
    expect(textos).toContain('Caja : chica');
    expect(textos).not.toContain('Caja clave:privada');

    // El texto tampoco suelta el nombre suprimido, y avisa de ello.
    const evento = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(evento?.reply).not.toContain('Caja clave:privada');
    expect(evento?.reply).toContain('Hay cuentas que no se pueden mostrar con seguridad');
    // Su nombre no llegaria a un resumen confirmable: la via real es la CLI.
    expect(evento?.reply).toContain('npm run account:list');
    expect(evento?.reply).toContain('npm run movement:add');
    expect(evento?.reply).not.toContain('escribe su nombre');
    expect(await movimientos()).toHaveLength(0);
  });

  it('si ninguna cuenta se puede mostrar, el fallback es honesto y no hay botones', async () => {
    await database.dataSource.getRepository(Account).update({ id: ves.id }, { active: false });
    await database.dataSource.getRepository(Account).update({ id: caja.id }, { active: false });
    await accounts.add({ name: 'Caja clave:privada', currency: 'VES' });

    await capturar('e1', 'gasto 20 cafe', { currency: 'VES' });

    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    const evento = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(evento?.reply).toContain('Hay cuentas activas en VES');
    expect(evento?.reply).not.toContain('Caja clave:privada');
    // No se promete que escribir el nombre la alcance: se dice la via de la CLI.
    expect(evento?.reply).toContain('npm run account:list');
    expect(evento?.reply).toContain('npm run movement:add');
    expect(evento?.reply).not.toContain('Indica el nombre exacto');
    expect(await movimientos()).toHaveLength(0);
  });

  it('mas de veinte cuentas: la lista se corta, se avisa y no se repite en el texto', async () => {
    for (let index = 0; index < 21; index += 1) {
      await accounts.add({ name: `Cuenta ${String(index).padStart(2, '0')}`, currency: 'VES' });
    }

    await capturar('e1', 'gasto 20 cafe', { currency: 'VES' });

    // Veinte cuentas y el boton de descartar.
    const botones = await service.deliveryButtons('e1', CHAT_ID);
    expect(botones).toHaveLength(21);
    expect(botones[20]).toEqual([{ text: 'Cancelar', data: 'cap:cancel' }]);

    // Se avisa de que hay mas, y el texto no repite una lista parcial.
    const evento = await database.dataSource
      .getRepository(CaptureEvent)
      .findOneBy({ eventId: 'e1', chatId: CHAT_ID });
    expect(evento?.reply).toContain('Hay mas cuentas de las que se ofrecen aqui');
    expect(evento?.reply).not.toContain('cuentas:');
    // La cuenta que no aparece puede no estar en el catalogo del modelo: no se
    // promete que escribir su nombre la resuelva; se dice la via de la CLI.
    expect(evento?.reply).not.toContain('escribe su nombre');
    expect(evento?.reply).not.toContain('indica el nombre exacto');
    expect(evento?.reply).toContain('npm run account:list');
    expect(evento?.reply).toContain('npm run movement:add');
    expect(await movimientos()).toHaveLength(0);
  });

  it('un ingreso incompleto ofrece las mismas opciones que un gasto', async () => {
    await capturar('e1', 'cobro 50', { kind: 'income', amount: '50.00' });

    // La moneda primero.
    expect(await service.deliveryButtons('e1', CHAT_ID)).toEqual([
      [{ text: 'VES', data: 'cap:moneda:0' }],
      [{ text: 'USD', data: 'cap:moneda:1' }],
      [{ text: 'USDT', data: 'cap:moneda:2' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);

    // Y despues las cuentas de la moneda elegida.
    const moneda = await pulsar('e1', { type: 'currency', index: 1 }, 'b1');
    expect(moneda.buttons).toEqual([
      [{ text: 'Efectivo USD', data: 'cap:cuenta:0' }],
      [{ text: 'Cancelar', data: 'cap:cancel' }],
    ]);
    expect(await movimientos()).toHaveLength(0);

    // El resumen del ingreso y su confirmacion.
    const cuenta = await pulsar('b1', { type: 'account', index: 0 }, 'b2');
    expect(cuenta.reply).toContain('tipo: ingreso');
    expect(cuenta.buttons.flat().map((button) => button.data)).toContain('cap:confirm');

    const confirmado = await pulsar('b2', { type: 'confirm' }, 'b3');
    expect(confirmado.reply).toContain('Registrado');
    const rows = await movimientos();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'income', amountMinor: 5000n, currency: 'USD' });
  });
});
