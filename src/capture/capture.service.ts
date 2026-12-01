import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { Account } from '../accounts/account.entity';
import { isUniqueViolation } from '../data/unique-violation';
import { TransactionRunner } from '../data/transaction.runner';
import { dateInTimeZone } from '../domain/date';
import { ConflictError, FinancialError, ValidationError } from '../domain/errors';
import { Currency, CURRENCY_CODES, formatAmount, isCurrency, parseAmount } from '../domain/money';
import { DebtDirection } from '../debts/debt.entity';
import { DebtService } from '../debts/debt.service';
import { FinancialService } from '../financial/financial.service';
import { MovementKind } from '../financial/movement.entity';

import { AccountOption, InterpreterError, OperationInterpreter } from '../interpreter/interpreter';
import {
  DebtFollowUp,
  DebtFollowUpInterpreter,
  UnavailableDebtFollowUpInterpreter,
} from '../interpreter/debt-follow-up';
import { HistoryLoader, HistoryTurn } from '../interpreter/history-window';
import { Operation } from '../interpreter/operation.schema';
import { Capture, CaptureState } from './capture.entity';
import { CaptureEvent, CaptureEventState } from './capture-event.entity';
import {
  ACCOUNT_CLI_WITH_BUTTONS_INSTRUCTION,
  ACCOUNT_HIDDEN_NOTE,
  ACCOUNT_LIST_TRUNCATED_NOTE,
  ACCOUNT_UNAVAILABLE_NOTE,
  BROKEN_DEBT_DRAFT_REPLY,
  BUDGET_EXHAUSTED_REPLY,
  CANCELLED_REPLY,
  confirmationReply,
  CONVERSION_REPLY,
  CORRECTION_ACCOUNTS_REPLY,
  CORRECTION_AMOUNT_REPLY,
  CORRECTION_APPLIED_REPLY,
  CORRECTION_CANCELLED_REPLY,
  CORRECTION_CONFIRM_INERT_REPLY,
  CORRECTION_UNAVAILABLE_REPLY,
  CORRECTION_USE_BUTTONS_REPLY,
  correctionProblemReply,
  correctionReviewReply,  debtCreatedReply,
  debtSettledReply,
  DEBT_CLARIFY_REPLY,
  detailsReply,
  DRAFT_UNAVAILABLE_REPLY,
  draftChoiceReply,
  EMPTY_MESSAGE_REPLY,
  FOLLOW_UP_CLARIFY_REPLY,
  FOLLOW_UP_NO_CONTEXT_REPLY,
  FOLLOW_UP_REFORMULATE_REPLY,
  MULTIPLE_OPERATIONS_REPLY,
  noCompatibleAccountReply,
  NOTHING_TO_CANCEL_REPLY,
  NOTHING_TO_CONFIRM_REPLY,
  NO_SUMMARY_SEEN_REPLY,
  NOT_CONFIGURED_REPLY,
  NOT_READY_REPLY,
  registeredReply,
  RESEND_REPLY,
  RETRY_REPLY,
  safeErrorMessage,
  TOO_LONG_REPLY,
  UNSUPPORTED_REPLY,
  unclearReply,
  unshowableAccountReply,
} from './capture-format';
import { choiceIndex, DebtCapture } from './debt-capture';
import { DebtDraft, serializeDebtDraft } from './debt-draft';
import { PromptEvidenceLoader } from './prompt-evidence';
import { canShowText } from './reviewed-buttons';
import {
  DraftAction,
  DraftOption,
  DraftOptionKind,
  DraftPromptMetadata,
  decodeDraftPrompt,
  draftPromptButtons,
  draftPromptFor,
  encodeDraftPrompt,
} from './draft-prompt';
import {
  Draft,
  DraftProblem,
  DraftResult,
  draftOf,
  emptyDraft,
  normalizeAmount,
  normalizeCounterparty,
  normalizeDescription,
  PendingDraft,
  resolveDate,
  toPendingOperation,
  validateDebtDraft,
  validateDraft,
  withoutFullAuthorization,
} from './draft';
import { BudgetExhaustedError, DEFAULT_TIME_ZONE, InferenceBudgetService } from './inference-budget.service';
import { sourceKeyFor } from './source-key';
import { TelegramButtonRows } from '../telegram/telegram-buttons';
import {
  CorrectionAction,
  CorrectionMetadata,
  correctionButtons,
  parseCorrectionValue,
} from './correction';
import { encodeMetadata, decodeMetadata } from './correction-metadata';
import {
  isReadOnlyDebtQuestion,
  mentionsConversion,
  mentionsDebt,
  mentionsMultipleAmounts,
} from './text-signals';

/** Longitud maxima del texto original que se guarda mientras el borrador esta vivo. */
const MAX_SOURCE_TEXT_LENGTH = 1000;

/**
 * Numero maximo de cuentas que se ofrecen en el selector de cuenta.
 *
 * El limite se aplica **antes de persistir** la lista del prompt: lo que se guarda
 * es lo que se ofrece. Si hay mas cuentas elegibles, se avisa y la via real es la CLI:
 * escribir el nombre no resuelve una cuenta que no esta en el listado (el modelo
 * puede no conocerla).
 */
const MAX_ACCOUNT_OPTIONS = 20;

/**
 * Cola de la captura. El `handle` completo se serializa por conexion: asi no se
 * solapan dos inferencias ni dos escrituras sobre el mismo borrador.
 */
const queues = new WeakMap<DataSource, Promise<unknown>>();

export interface CaptureRequest {
  /** Identificador del evento en el transporte. Lo entrega la fuente autorizada. */
  eventId: string;
  /** Conversacion (chat o canal) del evento. */
  chatId: string;
  text: string;
  /** Marca de tiempo del mensaje. */
  receivedAt: string;
  /**
   * Carga **perezosa** del historial del chat. Solo se usa si el mensaje necesita
   * contexto (una pregunta de seguimiento): los comandos y las operaciones normales no
   * la piden. Sin historial, la pregunta se responde pidiendo la persona.
   */
  history?: HistoryLoader | null;
  /**
   * La evidencia de que el prompt de un borrador llego al chat. La define el
   * transporte (Telegram) y es **opcional**: sin ella (los llamadores que no son
   * Telegram, o los borradores anteriores al puntero de prompt) el `/confirm` se
   * comporta como antes.
   */
  promptShown?: PromptEvidenceLoader | null;
}

/** Una pulsacion de boton de correccion, ya verificada por el transporte. */
export interface CorrectionActionRequest {
  /** Evento que emitio el prompt pulsado (la entrega del boton). */
  originEventId: string;
  /** Evento nuevo de esta pulsacion. */
  eventId: string;
  chatId: string;
  userId: string;
  action: CorrectionAction;
}

/** Lo que responde el backend a una pulsacion de correccion. */
export interface CorrectionActionResult {
  /** Respuesta al usuario; `null` si no hay. */
  reply: string | null;
  /** Botones de la respuesta. */
  buttons: TelegramButtonRows;
  /** Aviso breve de Telegram; `null` si no hay. */
  notice: string | null;
}

/** Una pulsacion de boton de un prompt de borrador, ya verificada por el transporte. */
export interface DraftActionRequest {
  /** Evento que emitio el prompt pulsado (la entrega del boton). */
  originEventId: string;
  /** Evento nuevo de esta pulsacion. */
  eventId: string;
  chatId: string;
  userId: string;
  action: DraftAction;
}

/** Lo que responde el backend a una pulsacion de un prompt de borrador. */
export interface DraftActionResult {
  /** Respuesta al usuario; `null` si no hay. */
  reply: string | null;
  /** Botones de la respuesta. */
  buttons: TelegramButtonRows;
  /** Aviso breve de Telegram; `null` si no hay. */
  notice: string | null;
  /** Movimiento registrado por esta pulsacion, si hubo. */
  movementId?: string | null | undefined;
}

/**
 * Lo que una pulsacion de borrador relee dentro de su transaccion: el borrador **de esa
 * version**, el prompt vigente de este chat y la fase que ofrecio el teclado.
 */
interface DraftContext {
  /** El borrador vivo, con la version del prompt pulsado. */
  draft: Capture;
  /** El evento del prompt pulsado (completo, mismo chat). */
  prompt: CaptureEvent;
  /** Los metadatos del prompt, validos para la fase. */
  metadata: DraftPromptMetadata;
}

/** La version del borrador que se confirma: el prompt pulsado. */
interface DraftVersion {
  /** El evento del prompt: la version vigente del borrador. */
  promptEventId: string;
}

/**
 * Lo que falta en un borrador **ordinario** (un gasto o un ingreso) y las opciones que
 * se pueden ofrecer con botones.
 */
interface DraftOffer {
  /** Que se esta eligiendo: la moneda o la cuenta. */
  kind: DraftOptionKind;
  /** Las opciones, en orden, tal como se ofrecen (ya acotadas). */
  options: DraftOption[];
  /**
   * Las cuentas que se pueden listar en el texto. Vacio si la lista esta cortada o si
   * hay nombres que no se pueden mostrar: una lista parcial podria parecer la entera.
   */
  accounts: AccountOption[];
  /** `true` si hay mas cuentas elegibles de las que se ofrecen. */
  truncated: boolean;
  /** `true` si alguna cuenta elegible no se puede mostrar con seguridad. */
  hidden: boolean;
}

/**
 * El resultado de una transicion de correccion: su respuesta, sus botones y el estado
 * del borrador despues de ella.
 */
interface CorrectionTransition {
  reply: string;
  buttons: TelegramButtonRows;
  captureState: CaptureState | null;
  notice: null;
}

/** El origen de una correccion: el evento que la ofrecio y su gasto. */
interface CorrectionOrigin {
  /** Evento de captura que ofrecio la correccion. */
  eventId: string;
  /** Movimiento que se quiere corregir. */
  movementId: string;
  /** Clave del origen (`sourceKeyFor` del evento que la ofrecio). */
  sourceKey: string;
}

/**
 * Lo que una transicion de correccion relee dentro de su transaccion: el borrador
 * **de esa version**, el prompt vigente de este chat y el ancla de este chat.
 */
interface CorrectionContext {
  /** El borrador correctivo vivo, con la version del prompt pulsado. */
  draft: Capture;
  /** El evento del prompt pulsado (completo, mismo chat). */
  prompt: CaptureEvent;
  /** Los metadatos del prompt, validos para la fase. */
  metadata: CorrectionMetadata;
  /** El evento de origen (la oferta), en el mismo chat. */
  origin: CaptureEvent;
  /** El gasto que se corrige. */
  movementId: string;
  /** La clave del origen (`sourceKeyFor` del evento que ofrecio la correccion). */
  originKey: string;
}

export interface CaptureOutcome {
  eventId: string;
  chatId: string;
  /** Estado del borrador de la conversacion despues de atender el evento. */
  captureState: CaptureState | null;
  /** Respuesta al usuario. Es durable: un evento repetido reproduce la misma. */
  reply: string;
  /** `true` si el evento ya estaba procesado y se devuelve la respuesta guardada. */
  replayed: boolean;
  /** Movimiento registrado por este evento, si hubo. */
  movementId: string | null;
}

/**
 * Lo que la captura dice de un borrador vivo: su identidad, su conversacion y la clave
 * de su origen. Es lo unico que un transporte necesita para decidir si ese borrador
 * sigue siendo suyo: la captura no expone el borrador entero.
 */
export interface PendingOrigin {
  id: string;
  chatId: string;
  sourceKey: string;
}

interface NormalizedRequest {
  eventId: string;
  chatId: string;
  text: string;
  receivedAt: Date;
  /** La carga perezosa del historial: `null` si el transporte no lo trae. */
  history: HistoryLoader | null;
  /** La evidencia de que el prompt llego al chat: `null` si el transporte no la trae. */
  promptShown: PromptEvidenceLoader | null;
}

@Injectable()
export class CaptureService {
  /** La captura de deudas: prepara borradores, responde consultas y explica errores. */
  private readonly debtCapture: DebtCapture;

  constructor(
    private readonly dataSource: DataSource,
    private readonly transactions: TransactionRunner,
    private readonly financial: FinancialService,
    private readonly interpreter: OperationInterpreter,
    private readonly budget: InferenceBudgetService,
    private readonly debts: DebtService,
    /**
     * La via de seguimiento. Es **opcional**: sin ella la pregunta contextual se
     * responde pidiendo la persona de forma explicita, sin tocar el borrador.
     */
    private readonly followUp: DebtFollowUpInterpreter = new UnavailableDebtFollowUpInterpreter(),
  ) {
    this.debtCapture = new DebtCapture(this.debts);
  }

  /**
   * Atiende un evento del transporte y devuelve la respuesta al usuario.
   *
   * El evento es idempotente: repetirlo reproduce la respuesta guardada sin volver a
   * interpretar ni volver a gastar. Nada se registra en la base hasta que el usuario
   * confirma explicitamente con `/confirm`.
   */
  async handle(request: CaptureRequest): Promise<CaptureOutcome> {
    const input = normalizeRequest(request);
    const previous = queues.get(this.dataSource) ?? Promise.resolve();
    const result = previous.then(() => this.process(input));
    queues.set(
      this.dataSource,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  /**
   * Los borradores vivos de las conversaciones, con su origen.
   *
   * La captura es la unica que sabe que borrador esta vivo: quien los necesita (el
   * transporte, al revisar que trabajo sigue autorizado) los pide aqui y decide que
   * hacer con ellos. El `manager` es obligatorio: la lectura comparte transaccion con
   * la decision que se tome sobre ellos.
   */
  async pendingOrigins(manager: EntityManager): Promise<PendingOrigin[]> {
    const rows = await manager.getRepository(Capture).find({
      where: { state: In(['awaiting_details', 'awaiting_confirmation']) },
    });
    return rows.map((row) => ({ id: row.id, chatId: row.chatId, sourceKey: row.sourceKey }));
  }

  /**
   * Cancela el borrador vivo de una conversacion: no queda texto original ni datos de
   * deuda. Solo se toca el borrador **vivo**: lo ya registrado no se toca.
   *
   * El `manager` es obligatorio: la cancelacion comparte transaccion con lo que la
   * acompaña (la limpieza del transporte, por ejemplo). Cancelar por conversacion es lo
   * mismo que cancelar por id: hay un unico borrador vivo por conversacion.
   */
  async cancelPending(chatId: string, manager: EntityManager): Promise<void> {
    const repository = manager.getRepository(Capture);
    // El borrador correctivo se limpia entero: sin su ancla y sin su propuesta no se
    // puede confirmar ni volver a aplicar.
    await repository.update(
      { chatId, kind: 'expense_correction', state: In(['awaiting_details', 'awaiting_confirmation']) },
      {
        state: 'cancelled',
        sourceText: null,
        debtPayload: null,
        correctionTargetEventId: null,
        amount: null,
        currency: null,
        accountId: null,
        occurredOn: null,
        description: null,
      },
    );
    await repository.update(
      { chatId, state: In(['awaiting_details', 'awaiting_confirmation']) },
      { state: 'cancelled', sourceText: null, debtPayload: null },
    );
  }

  private async process(input: NormalizedRequest): Promise<CaptureOutcome> {
    // La forma de la pregunta de consulta de deuda que no depende del modelo. Si el
    // clasificador falla, una pregunta de lectura **no** cancela el borrador: no es una
    // correccion. La señal es grammatical y conservadora (ver `text-signals`) y se
    // calcula **una sola vez**, antes de crear el evento: decide con que estado nace.
    const readOnlyQuestion = isReadOnlyDebtQuestion(input.text);

    const existing = await this.findEvent(input.eventId, input.chatId);
    if (existing) {
      if (existing.state === 'processing') {
        // La inferencia quedo interrumpida: no se vuelve a llamar al proveedor.
        return this.markUncertain(existing, input, RETRY_REPLY);
      }
      if (existing.state === 'reading') {
        // La consulta de seguimiento quedo a medias: se completa sin volver a gastar
        // y sin tocar el borrador.
        return this.recoverReading(existing, input);
      }
      return replay(existing);
    }

    const command = detectCommand(input.text);
    const pending = await this.findPendingCapture(input.chatId);

    // Un borrador correctivo vivo: el texto del usuario es el valor de la
    // correccion, no una operacion nueva. No se infiere nada para corregir.
    //
    // La transicion crea su evento **en la misma transaccion** que el borrador: si
    // el guardado falla, no queda evento a medias ni se pierde la propuesta, y el
    // reintento con el mismo id vuelve a emitirla.
    if (
      command === null &&
      pending?.kind === 'expense_correction' &&
      !readOnlyQuestion &&
      input.text.trim().length > 0
    ) {
      return this.correctionValue(input, pending);
    }

    let event: CaptureEvent;
    try {
      event = await this.createEvent(input, readOnlyQuestion ? 'reading' : 'processing');
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      // Otra escritura registro el mismo evento: se reproduce su respuesta guardada.
      const winner = await this.findEvent(input.eventId, input.chatId);
      if (!winner) {
        throw error;
      }
      if (winner.state === 'processing') {
        return this.markUncertain(winner, input, RETRY_REPLY);
      }
      if (winner.state === 'reading') {
        return this.recoverReading(winner, input);
      }
      return replay(winner);
    }

    if (command === 'confirm') {
      return this.confirm(event, input);
    }
    if (command === 'cancel') {
      return this.cancel(event, input);
    }
    if (input.text.trim().length === 0) {
      return this.complete(event, input, null, EMPTY_MESSAGE_REPLY);
    }

    // Un borrador correctivo no se pasa al modelo ni se mezcla con uno normal.
    const modelPending = pending !== null && pending.kind === 'expense_correction' ? null : pending;
    const pendingDraft = modelPending === null ? null : this.pendingOf(modelPending);

    // Una eleccion de la lista de deudas se resuelve **antes** del modelo: el numero
    // es la fuente de verdad (el id guardado es el que se paga) y asi no se gasta
    // inferencia en un mensaje que ya esta dicho.
    if (modelPending !== null && pendingDraft !== null) {
      const choice = choiceIndex(input.text, pendingDraft.draft.debt?.choices ?? []);
      if (choice !== null) {
        return this.debtChoice(event, input, modelPending, pendingDraft, choice);
      }
    }

    // La forma de la pregunta de consulta de deuda que no depende del modelo ya se
    // calculo al principio (ver `readOnlyQuestion`): si el clasificador falla, una
    // pregunta de lectura **no** cancela el borrador: no es una correccion.

    if (!this.interpreter.enabled) {
      // Una pregunta de lectura no cancela el borrador: no es una correccion.
      return readOnlyQuestion
        ? this.complete(event, input, pending?.state ?? null, NOT_CONFIGURED_REPLY)
        : this.markUncertain(event, input, NOT_CONFIGURED_REPLY);
    }

    const accounts = await this.activeAccounts();
    const defaultDate = dateInTimeZone(input.receivedAt, DEFAULT_TIME_ZONE);
    const candidates = await this.debtCapture.candidates();

    let operation: Operation;
    try {
      await this.budget.reserve();
      operation = await this.interpreter.interpret({
        text: input.text,
        accounts,
        defaultDate,
        pending: modelPending ? toPendingOperation(modelPending) : null,
        debts: candidates.debts,
        debtsTruncated: candidates.truncated,
      });
    } catch (error) {
      if (readOnlyQuestion) {
        // La pregunta no se pudo clasificar: se responde sin tocar el borrador (no es
        // una correccion) y sin reintentar.
        if (error instanceof BudgetExhaustedError) {
          return this.complete(event, input, pending?.state ?? null, BUDGET_EXHAUSTED_REPLY);
        }
        if (error instanceof InterpreterError && error.reason === 'too_long') {
          return this.complete(event, input, pending?.state ?? null, TOO_LONG_REPLY);
        }
        return this.complete(event, input, pending?.state ?? null, RETRY_REPLY);
      }
      if (error instanceof BudgetExhaustedError) {
        return this.markUncertain(event, input, BUDGET_EXHAUSTED_REPLY);
      }
      if (error instanceof InterpreterError && error.reason === 'too_long') {
        return this.markUncertain(event, input, TOO_LONG_REPLY);
      }
      return this.markUncertain(event, input, RETRY_REPLY);
    }

    // Una pregunta de lectura que el clasificador resuelve como otra cosa (una
    // operacion, un pago, una duda) **no se escribe**: la rama es de solo lectura.
    if (readOnlyQuestion && operation.kind !== 'debt_follow_up' && operation.kind !== 'debt_query') {
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_REFORMULATE_REPLY);
    }

    // Una consulta de deudas es de solo lectura: va antes de cualquier conversion,
    // operacion multiple o descarte, y no toca el borrador pendiente.
    if (operation.kind === 'debt_query') {
      // La forma inequivoca de la pregunta de seguimiento **no** es una consulta
      // general: depende de un turno anterior del chat. Se resuelve con la ventana (o
      // se pide la persona), nunca con una lista de deudas: un nombre que venga del
      // modelo no se usa.
      if (readOnlyQuestion) {
        return this.debtFollowUp(event, input, pending, accounts);
      }
      const reply = await this.debtCapture.query({
        operation,
        accounts,
        text: input.text,
      });
      return this.complete(event, input, pending?.state ?? null, reply);
    }

    // Una pregunta contextual ("¿y cuánto le debía inicialmente?") se resuelve con la
    // ventana del chat. Tambien es de solo lectura: no toca el borrador pendiente.
    if (operation.kind === 'debt_follow_up') {
      return this.debtFollowUp(event, input, pending, accounts);
    }

    if (operation.kind === 'transfer' || mentionsConversion(input.text)) {
      return this.discard(event, input, pending, CONVERSION_REPLY);
    }
    if (mentionsMultipleAmounts(input.text)) {
      return this.discard(event, input, pending, MULTIPLE_OPERATIONS_REPLY);
    }
    if (operation.kind === 'unsupported') {
      return this.discard(event, input, pending, UNSUPPORTED_REPLY);
    }
    if (operation.kind === 'unclear') {
      const draft = pendingDraft?.draft ?? emptyDraft();
      // Un mensaje que no se entiende no conserva ni la autorizacion de pago total ni el
      // importe derivado de ella: se vuelve a pedir el pago.
      const cleared = withoutFullAuthorization(draft);
      const isDebt = cleared.kind === 'debt_create' || cleared.kind === 'debt_settle';
      const problems = isDebt
        ? validateDebtDraft(cleared, accounts)
        : validateDraft(cleared, accounts);
      return this.saveDraft(event, input, pending, {
        draft: cleared,
        state: 'awaiting_details',
        reply: unclearReply(problems, accounts),
      });
    }
    if (operation.kind === 'debt_create') {
      const prepared = await this.debtCapture.prepareCreate({ operation, accounts, defaultDate });
      return this.saveDraft(event, input, pending, prepared);
    }
    if (operation.kind === 'debt_settle') {
      const prepared = await this.debtCapture.prepareSettle({
        operation,
        accounts,
        defaultDate,
        text: input.text,
        pending: pendingDraft,
        resolved: null,
      });
      return this.saveDraft(event, input, pending, prepared);
    }

    // Salvaguarda: el mensaje habla de una deuda y el modelo lo clasifico como gasto o
    // ingreso. No se registra nada: se pregunta que quiso decir.
    if (mentionsDebt(input.text)) {
      return this.saveDraft(event, input, pending, {
        draft: emptyDraft(),
        state: 'awaiting_details',
        reply: DEBT_CLARIFY_REPLY,
      });
    }

    const draft: Draft = {
      kind: operation.kind,
      amount: normalizeAmount(operation.amount),
      currency: operation.currency === null ? null : operation.currency.trim(),
      accountId: operation.accountId === null ? null : operation.accountId.trim(),
      occurredOn: resolveDate(operation.occurredOn, defaultDate),
      description: normalizeDescription(operation.description),
      debt: null,
    };
    const problems = validateDraft(draft, accounts);
    if (problems.length > 0) {
      return this.saveDraft(event, input, pending, this.missingDetails(draft, problems, accounts));
    }
    return this.saveDraft(event, input, pending, {
      draft,
      state: 'awaiting_confirmation',
      reply: confirmationReply(draft, accounts),
    });
  }

  /**
   * Pregunta **contextual**: el mensaje depende de un turno anterior del chat ("¿y
   * cuánto le debia inicialmente?").
   *
   * Se resuelve con una llamada propia que ve la ventana del chat como **datos**, y
   * la respuesta sale de la base de datos: el historial nunca aporta importes ni
   * estados. La rama es de **solo lectura**: no toca el borrador, no registra nada y
   * no elige deudas.
   *
   * Si no hay ventana, o no se puede resolver de quien es la pregunta, se pide la
   * persona de forma explicita (sin listar todas las deudas). Un fallo del proveedor
   * **no** cancela el borrador: se pide repetir la pregunta.
   *
   * Tambien se resuelve aqui un **grupo por direccion** ("lo que debo nada mas"): no
   * tiene persona, asi que su filtro es la direccion; sin estado explicito solo
   * salen las pendientes (tambien en el detalle) y no se usa ningun id escrito.
   */
  private async debtFollowUp(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture | null,
    accounts: AccountOption[],
  ): Promise<CaptureOutcome> {
    // El evento queda en 'reading' **antes de cualquier carga**: si la ventana no se
    // puede leer, o si la llamada se interrumpe, la reentrada ve este estado y completa
    // la respuesta **sin volver a gastar** y sin tocar el borrador. La forma inequivoca
    // ya nacio en 'reading' (no hay transicion que repetir); una pregunta que solo el
    // modelo reconocio viene en 'processing' y se marca aqui.
    if (event.state !== 'reading') {
      await this.markReading(event);
    }

    let window: HistoryTurn[];
    try {
      window = await this.readHistoryWindow(input);
    } catch (error) {
      // El historial no se pudo leer: se pide repetir la pregunta. No se reserva ni se
      // llama al proveedor, y el borrador no se toca.
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_REFORMULATE_REPLY);
    }
    if (window.length === 0) {
      // Sin ventana no hay referencia que resolver: se pide la persona.
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_NO_CONTEXT_REPLY);
    }

    let answer: DebtFollowUp;
    try {
      await this.budget.reserve();
      answer = await this.followUp.resolve({ text: input.text, history: window });
    } catch (error) {
      if (error instanceof BudgetExhaustedError) {
        return this.complete(event, input, pending?.state ?? null, BUDGET_EXHAUSTED_REPLY);
      }
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_REFORMULATE_REPLY);
    }

    const counterparty = normalizeCounterparty(answer.counterparty);
    const isGroup = answer.kind === 'debt_group';
    if (answer.kind === 'clarify') {
      // No se sabe de quien es la pregunta (o hay varias personas posibles): se pide,
      // sin listar todas las deudas.
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_CLARIFY_REPLY);
    }
    if (isGroup) {
      // Un **grupo** por direccion: la direccion tiene que estar clara y no hay
      // persona. La contraparte se comprueba **literalmente**: un grupo no admite una
      // persona, ni siquiera una cadena vacia. Un grupo sin direccion, o con una
      // persona, es contradictorio: se pide y no se lista nada (fail-closed: nunca se
      // amplia a todas las deudas).
      if (answer.direction === null || answer.counterparty !== null) {
        return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_CLARIFY_REPLY);
      }
    } else if (counterparty === null) {
      // Una consulta de una persona sin persona no se amplia: se pide la persona,
      // aunque la direccion este clara.
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_CLARIFY_REPLY);
    }

    // La consulta la responde el backend con los datos **actuales**: la misma consulta
    // de deudas, con los filtros que resolved la pregunta. El grupo filtra por
    // direccion y deja la contraparte en null.
    let reply: string;
    try {
      reply = await this.debtCapture.query({
        operation: {
          kind: 'debt_query',
          amount: null,
          currency: answer.currency,
          accountId: null,
          occurredOn: null,
          description: null,
          debt: {
            direction: answer.direction,
            counterparty,
            debtId: null,
            settlementMode: null,
            // En el grupo el estado es explicito por defecto: sin el, el detalle
            // dejaria pasar tambien las deudas saldadas. Un estado pedido de forma
            // explicita manda. Las vistas nominales conservan su politica previa.
            status: isGroup ? (answer.status ?? 'pending') : answer.status,
            queryDetail: answer.queryDetail,
          },
        },
        accounts,
        // El id escrito manda sobre los filtros de una **consulta nominal**: es su
        // politica previa y no se toca. En el grupo no se extraen ids: un id escrito
        // sustituiria la direccion y podria devolver el lado contrario.
        text: isGroup ? '' : input.text,
      });
    } catch (error) {
      // Fallo de **solo lectura**: la respuesta se pide de nuevo y el borrador no se
      // toca. Esta rama no registra nada ni elige deudas.
      return this.complete(event, input, pending?.state ?? null, FOLLOW_UP_REFORMULATE_REPLY);
    }
    return this.complete(event, input, pending?.state ?? null, reply);
  }

  /**
   * La ventana del chat del mensaje actual. Se carga **una vez** y solo cuando hace
   * falta: los comandos y las operaciones normales no la piden.
   *
   * Solo viajan el rol y el texto: ningun metadato interno del transporte sale de aqui.
   */
  private async readHistoryWindow(input: NormalizedRequest): Promise<HistoryTurn[]> {
    const loader = input.history;
    if (loader === null) {
      return [];
    }
    const turns = await loader();
    return turns.map((turn) => ({ role: turn.role, text: turn.text }));
  }

  /**
   * Elige una deuda de la lista numerada que quedo pendiente y prepara el pago con
   * ella. La lista y el pago los prepara la captura de deudas; aqui solo se guarda
   * lo que devuelve.
   */
  private async debtChoice(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture,
    pendingDraft: PendingDraft,
    index: number,
  ): Promise<CaptureOutcome> {
    const accounts = await this.activeAccounts();
    const defaultDate = dateInTimeZone(input.receivedAt, DEFAULT_TIME_ZONE);
    const prepared = await this.debtCapture.choose({
      pending: pendingDraft,
      index,
      accounts,
      defaultDate,
      text: input.text,
    });
    return this.saveDraft(event, input, pending, prepared);
  }

  /**
  /**
   * Los botones de una entrega: salen de los metadatos del evento, que se guardaron
   * con su respuesta. Si el evento no ofrece nada, no hay botones.
   */
  async deliveryButtons(eventId: string, chatId: string): Promise<TelegramButtonRows> {
    const event = await this.findEvent(eventId, chatId);
    return this.buttonsOf(event?.metadata ?? null);
  }

  /**
   * Los botones de un evento: los de su prompt (correccion o borrador). Los metadatos
   * son los que se guardaron **con** la respuesta, asi que el teclado sale tal cual
   * estaba, sin reconstruirlo con los datos de ahora.
   */
  private buttonsOf(metadata: string | null): TelegramButtonRows {
    const correction = decodeMetadata(metadata);
    if (correction !== null) {
      return correctionButtons(correction);
    }
    return draftPromptButtons(decodeDraftPrompt(metadata));
  }

  /**
   * Una pulsacion de boton de un prompt de borrador, **ya verificada por el
   * transporte**: el boton pulsado es exactamente uno de una entrega enviada a ese
   * chat y ese usuario.
   *
   * Aqui se comprueba que la pulsacion pertenece a la **version vigente** del prompt
   * (el borrador apunta al evento que lo ofrecio), que el prompt es de este chat y
   * de la fase esperada, y que el borrador sigue vivo. Un boton viejo, de otra fase o
   * de otro borrador no cambia nada.
   *
   * Cada transicion ocurre en **una sola transaccion**: relee el borrador y el prompt,
   * escribe el resultado (borrador, ledger y evento) y lo cierra.
   */
  async applyDraftAction(request: DraftActionRequest): Promise<DraftActionResult> {
    try {
      return await this.transactions.run(async (manager) => {
        const event = await this.findOrCreateEvent(manager, request.eventId, request.chatId);
        if (event.state === 'completed') {
          // La pulsacion ya se atendio: se reproduce su respuesta, sin repetir nada.
          return {
            reply: event.reply,
            buttons: this.buttonsOf(event.metadata),
            notice: null,
            movementId: event.movementId,
          };
        }
        const context = await this.draftContext(manager, request);
        if (context === null) {
          return this.closeEvent(manager, event, DRAFT_UNAVAILABLE_REPLY, null);
        }
        if (request.action.type === 'cancel') {
          return this.cancelDraft(manager, event, context);
        }
        if (request.action.type === 'currency' || request.action.type === 'account') {
          return this.chooseDraftOption(
            manager,
            event,
            context,
            request.action.type,
            request.action.index,
          );
        }
        return this.confirmDraft(manager, event, context);
      });
    } catch (error) {
      if (error instanceof FinancialError) {
        // Un rechazo de dominio es una respuesta **terminal**: reintentarla no
        // cambiaria nada. Se guarda durable en el evento, asi que el mismo evento
        // reproduce la misma respuesta y el transporte cierra la pulsacion.
        return await this.recordDraftFailure(request, error);
      }
      // Un fallo de infraestructura **no** es una respuesta: se propaga. La
      // transaccion se ha revertido (no queda ni el movimiento ni el borrador movido)
      // y el transporte reintenta la pulsacion pendiente, sin confirmarla: el mismo
      // evento la completa cuando la base vuelva a responder, y se escribe una sola
      // vez.
      throw error;
    }
  }

  /**
   * La respuesta terminal de un rechazo de dominio: queda **guardada** en el evento,
   * de modo que el mismo evento la reproduce y no se reintenta nada.
   *
   * Un rechazo de una **confirmacion** no deja el borrador como estaba: relee la
   * version exacta del prompt pulsado y, si sigue vigente, lo pasa a la fase de
   * "faltan datos" con este evento como prompt nuevo. El boton del resumen anterior
   * queda inerte: un rechazo no se reintenta con el mismo resumen.
   */
  private async recordDraftFailure(
    request: DraftActionRequest,
    error: unknown,
  ): Promise<DraftActionResult> {
    const pending = await this.findPendingCapture(request.chatId);
    const isDebt = pending !== null && (pending.kind === 'debt_create' || pending.kind === 'debt_settle');
    const detail = isDebt
      ? await this.debtCapture.errorMessage(error, draftOf(pending))
      : safeErrorMessage(error);
    const reply =
      request.action.type === 'cancel'
        ? `No se pudo descartar la operacion: ${detail}`
        : `No se pudo registrar la operacion: ${detail}`;
    return this.transactions.run(async (manager) => {
      const event = await this.findOrCreateEvent(manager, request.eventId, request.chatId);
      if (event.state === 'completed') {
        // La pulsacion ya se atendio: se reproduce su respuesta, sin repetir nada.
        return {
          reply: event.reply,
          buttons: this.buttonsOf(event.metadata),
          notice: null,
          movementId: event.movementId,
        };
      }
      // La version exacta: solo se toca el borrador del prompt pulsado, y solo si
      // sigue siendo el vigente. Otro borrador no se toca.
      const context = await this.draftContext(manager, request);
      if (context !== null && request.action.type === 'confirm') {
        await this.saveDraftIn(
          manager,
          event,
          context.draft.chatId,
          context.draft,
          this.rejectionOf(context.draft, reply, true),
          null,
        );
        return {
          reply,
          buttons: draftPromptButtons(draftPromptFor('awaiting_details')),
          notice: null,
          movementId: null,
        };
      }
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply, captureState: null, movementId: null, metadata: null },
      );
      return { reply, buttons: [], notice: null, movementId: null };
    });
  }

  /**
   * El rechazo de una confirmacion (por texto o por boton): el borrador deja de ser
   * confirmable y pasa a la fase de "faltan datos", con un prompt nuevo.
   *
   * `revokeTotal` revoca la autorizacion de un pago total: un pago rechazado no
   * vuelve a ser un pago total sin que el usuario lo pida otra vez.
   */
  private rejectionOf(draft: Capture, reply: string, revokeTotal: boolean): DraftResult {
    const data = draftOf(draft);
    const isDebt = draft.kind === 'debt_create' || draft.kind === 'debt_settle';
    return {
      draft: revokeTotal && isDebt ? withoutFullAuthorization(data) : data,
      state: 'awaiting_details',
      reply,
    };
  }

  /**
   * Registra la operacion ordinaria del borrador: el dominio escribe y el borrador y el
   * evento se cierran en la **misma transaccion**. Si algo falla, no queda ni el
   * movimiento ni el borrador movido.
   *
   * `vigente` es la version del borrador que se confirma (la del prompt pulsado): con
   * ella el guardado del borrador es condicional, para que un boton viejo no escriba
   * sobre otro borrador. Por texto (`/confirm`) no hay version: se confirma el
   * borrador vivo, como siempre.
   */
  private async registerDraft(
    manager: EntityManager,
    event: CaptureEvent,
    pending: Capture,
    accounts: AccountOption[],
    defaultDate: string,
    vigente: DraftVersion | null,
  ): Promise<{ message: string; movementId: string; metadata: string | null }> {
    const draft = draftOf(pending);
    const account = accounts.find((candidate) => candidate.id === pending.accountId);
    const result = await this.financial.register(
      {
        sourceKey: pending.sourceKey,
        accountId: pending.accountId as string,
        kind: pending.kind as MovementKind,
        money: {
          currency: pending.currency as Currency,
          minor: parseAmount(pending.amount as string, pending.currency as Currency),
        },
        occurredOn: pending.occurredOn ?? defaultDate,
        description: pending.description ?? undefined,
      },
      manager,
    );
    const closed = await manager.getRepository(Capture).update(
      vigente === null
        ? { id: pending.id }
        : { id: pending.id, state: 'awaiting_confirmation', promptEventId: vigente.promptEventId },
      { state: 'registered', sourceText: null },
    );
    if (vigente !== null && closed.affected !== 1) {
      throw new ConflictError('La operacion pendiente ya no esta vigente.');
    }
    const message = registeredReply(draft, account);
    // Solo un gasto ordinario ofrece correccion: un ingreso o un pago de deuda no se
    // corrigen asi. La oferta va **con la respuesta**, en esta misma transaccion.
    const metadata = encodeMetadata(
      pending.kind === 'expense'
        ? { kind: 'offer', origin: sourceKeyFor(pending.chatId, event.eventId) }
        : null,
    );
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      {
        state: 'completed',
        reply: message,
        captureState: 'registered',
        movementId: result.movement.id,
        metadata,
      },
    );
    return { message, movementId: result.movement.id, metadata };
  }

  /**
   * Registra la deuda del borrador (crearla o pagarla): el dominio escribe y el
   * borrador y el evento se cierran en la **misma transaccion**.
   *
   * `vigente` es la version del borrador que se confirma (la del prompt pulsado): con
   * ella el guardado del borrador es condicional, para que un boton viejo no escriba
   * sobre otro borrador. Por texto (`/confirm`) no hay version: se confirma el
   * borrador vivo, como siempre.
   */
  private async registerDebtDraft(
    manager: EntityManager,
    event: CaptureEvent,
    input: {
      pending: Capture;
      draft: Draft;
      debt: DebtDraft;
      minor: bigint;
      expected: bigint | null;
      vigente: DraftVersion | null;
    },
  ): Promise<{ message: string; movementId: string | null }> {
    const { pending, draft, debt, minor, expected, vigente } = input;
    if (draft.kind === 'debt_create') {
      await this.debts.create(
        {
          sourceKey: pending.sourceKey,
          direction: debt.direction as DebtDirection,
          counterparty: debt.counterparty as string,
          money: { currency: debt.currency as Currency, minor },
          occurredOn: debt.occurredOn as string,
          description: debt.description ?? undefined,
        },
        manager,
      );
      await this.closeDebtDraft(manager, pending, vigente);
      const message = debtCreatedReply(draft);
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply: message, captureState: 'registered', movementId: null },
      );
      return { message, movementId: null };
    }
    const settled = await this.debts.settle(
      {
        sourceKey: pending.sourceKey,
        debtId: debt.debtId as string,
        accountId: debt.accountId as string,
        money: { currency: debt.currency as Currency, minor },
        occurredOn: debt.occurredOn as string,
        expectedOutstandingMinor: expected as bigint,
        description: debt.description ?? undefined,
      },
      manager,
    );
    await this.closeDebtDraft(manager, pending, vigente);
    const message = debtSettledReply(draft);
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      {
        state: 'completed',
        reply: message,
        captureState: 'registered',
        movementId: settled.movement.id,
      },
    );
    return { message, movementId: settled.movement.id };
  }

  /**
   * Cierra el borrador de deuda: queda registrado y sin su carga de deuda. Con
   * version, el guardado es condicional: si el borrador cambio, no se escribe nada.
   */
  private async closeDebtDraft(
    manager: EntityManager,
    pending: Capture,
    vigente: DraftVersion | null,
  ): Promise<void> {
    const closed = await manager.getRepository(Capture).update(
      vigente === null
        ? { id: pending.id }
        : { id: pending.id, state: 'awaiting_confirmation', promptEventId: vigente.promptEventId },
      { state: 'registered', sourceText: null, debtPayload: null },
    );
    if (vigente !== null && closed.affected !== 1) {
      throw new ConflictError('La operacion pendiente ya no esta vigente.');
    }
  }

  /**
   * El contexto de una pulsacion de borrador: el borrador **de esa version**, el prompt
   * vigente de este chat y la fase que ofrecio el teclado. `null` si algo no encaja: el
   * boton es viejo o no es de este prompt, y no se toca nada.
   */
  private async draftContext(
    manager: EntityManager,
    request: DraftActionRequest,
  ): Promise<DraftContext | null> {
    const prompt = await manager.getRepository(CaptureEvent).findOneBy({
      eventId: request.originEventId,
      chatId: request.chatId,
      state: 'completed',
    });
    if (prompt === null) {
      return null;
    }
    const metadata = decodeDraftPrompt(prompt.metadata);
    if (metadata === null) {
      return null;
    }
    const draft = await manager.getRepository(Capture).findOneBy({
      chatId: request.chatId,
      // Solo el borrador vivo: uno ya registrado o descartado no admite pulsaciones.
      state: In(['awaiting_details', 'awaiting_confirmation']),
    });
    if (draft === null || draft.kind === 'expense_correction') {
      return null;
    }
    // La version: el prompt pulsado tiene que ser el vigente del borrador. Un boton
    // de una version anterior no aplica sobre el borrador actual, aunque sea el
    // mismo borrador.
    if (draft.promptEventId === null || draft.promptEventId !== prompt.id) {
      return null;
    }
    return { draft, prompt, metadata };
  }

  /**
   * Confirmar el borrador de un prompt: se **reutiliza** la misma validacion que usa
   * el `/confirm` de texto (borrador, deudas, revision y congelado), sin copiarla.
   *
   * El movimiento, el cierre del borrador y el cierre del evento salen en la **misma
   * transaccion**: si algo falla, no queda ni el movimiento ni el borrador movido.
   */
  private async confirmDraft(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
  ): Promise<DraftActionResult> {
    const draft = context.draft;
    if (context.metadata.phase !== 'confirm' || draft.state !== 'awaiting_confirmation') {
      // El prompt no ofrecia confirmar (o el borrador ya no tiene resumen): el boton
      // no vale y no se toca nada.
      return this.closeEvent(manager, event, DRAFT_UNAVAILABLE_REPLY, null);
    }
    const accounts = await this.activeAccounts(manager);
    const data = draftOf(draft);
    if (draft.kind === 'debt_create' || draft.kind === 'debt_settle') {
      return this.confirmDebtDraft(manager, event, context, accounts);
    }
    const problems = validateDraft(data, accounts);
    if (problems.length > 0) {
      // El resumen ya no vale: se piden los datos que faltan. El borrador pasa a esa
      // fase y este prompt es el nuevo vigente.
      return this.saveDraftForAction(
        manager,
        event,
        draft,
        this.missingDetails(data, problems, accounts),
      );
    }
    const defaultDate = dateInTimeZone(new Date(), DEFAULT_TIME_ZONE);
    const result = await this.registerDraft(
      manager,
      event,
      draft,
      accounts,
      defaultDate,
      { promptEventId: context.prompt.id },
    );
    return {
      reply: result.message,
      buttons: this.buttonsOf(result.metadata),
      notice: null,
      movementId: result.movementId,
    };
  }

  /**
   * Confirmar un borrador de deuda (crear o pagar): se **reutiliza** la misma
   * validacion que usa el `/confirm` de texto, con el pendiente congelado y la
   * autorizacion del pago total.
   */
  private async confirmDebtDraft(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
    accounts: AccountOption[],
  ): Promise<DraftActionResult> {
    const draft = context.draft;
    const data = draftOf(draft);
    const debt = data.debt;
    if (debt === null) {
      // El borrador guardado no se pudo leer: no se adivina nada.
      return this.saveDraftForAction(manager, event, draft, {
        draft: emptyDraft(),
        state: 'awaiting_details',
        reply: BROKEN_DEBT_DRAFT_REPLY,
      });
    }
    const problems = validateDebtDraft(data, accounts);
    if (problems.length > 0) {
      const title =
        data.kind === 'debt_create'
          ? 'Faltan datos para registrar la deuda:'
          : 'Faltan datos para registrar el pago:';
      // Un pago total sin autorizacion vigente no se queda guardado como tal: la
      // invalidacion se persiste para que el borrador no pueda volver a confirmar.
      return this.saveDraftForAction(manager, event, draft, {
        draft: withoutFullAuthorization(data),
        state: 'awaiting_details',
        reply: detailsReply(problems, accounts, title),
      });
    }

    // El importe y el pendiente congelado tienen que servir al dominio: si no, el
    // borrador esta roto y se pide de nuevo (no se registra nada).
    const amounts = readAmounts(data, debt);
    if (amounts === null || (data.kind === 'debt_settle' && amounts.expected === null)) {
      return this.saveDraftForAction(manager, event, draft, {
        draft: emptyDraft(),
        state: 'awaiting_details',
        reply: BROKEN_DEBT_DRAFT_REPLY,
      });
    }

    const result = await this.registerDebtDraft(manager, event, {
      pending: draft,
      draft: data,
      debt,
      minor: amounts.minor,
      expected: amounts.expected,
      vigente: { promptEventId: context.prompt.id },
    });
    return { reply: result.message, buttons: [], notice: null, movementId: result.movementId };
  }

  /**
   * El borrador que **falta** datos: la respuesta y las opciones que se ofrecen.
   *
   * Solo se ofrece lo que se puede elegir de verdad: si lo que falta es la moneda o la
   * cuenta, hay botones (y el texto sigue siendo una alternativa); si lo que falta es
   * otra cosa (el importe, la fecha), no hay ningun boton que llevar a ninguna parte.
   */
  private missingDetails(
    draft: Draft,
    problems: DraftProblem[],
    accounts: AccountOption[],
  ): DraftResult {
    const offer = draftOffer(draft, accounts);
    if (offer === null) {
      return { draft, state: 'awaiting_details', reply: detailsReply(problems, accounts) };
    }
    if (offer.options.length === 0) {
      // No hay ninguna cuenta que se pueda ofrecer: se dice con honestidad y no se
      // ofrece nada.
      return {
        draft,
        state: 'awaiting_details',
        reply: offer.hidden
          ? unshowableAccountReply(problems, draft.currency)
          : noCompatibleAccountReply(problems, draft.currency),
      };
    }
    return {
      draft,
      state: 'awaiting_details',
      reply: draftChoiceReply(
        problems,
        offer.kind,
        offer.accounts,
        offerNotes(offer),
        offerInstruction(offer),
      ),
      options: offer.options,
    };
  }

  /**
   * El boton de **elegir** la moneda o la cuenta.
   *
   * La opcion se elige **por indice** contra la lista que se guardo con el prompt (la
   * foto de ese prompt, no una consulta del momento) y el borrador se **relee y se
   * valida** en la **misma transaccion**: la cuenta puede haber cambiado desde que se
   * ofrecio.
   *
   * Nunca registra nada: elegir solo completa el borrador. Si el borrador queda
   * completo, sale el resumen nuevo con su boton de confirmar.
   */
  private async chooseDraftOption(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
    kind: DraftOptionKind,
    index: number,
  ): Promise<DraftActionResult> {
    if (context.metadata.phase !== 'details' || context.draft.state !== 'awaiting_details') {
      // Un boton de elegir no aplica a un resumen: no se toca nada.
      return this.closeEvent(manager, event, DRAFT_UNAVAILABLE_REPLY, null);
    }
    const option = (context.metadata.options ?? [])[index];
    if (option === undefined || option.kind !== kind) {
      // Un indice que no existe (o de otra clase): no se toca nada.
      return this.closeEvent(manager, event, DRAFT_UNAVAILABLE_REPLY, null);
    }
    const accounts = await this.activeAccounts(manager);
    const data = draftOf(context.draft);
    if (kind === 'currency') {
      if (!isCurrency(option.value)) {
        return this.closeEvent(manager, event, DRAFT_UNAVAILABLE_REPLY, null);
      }
      const next: Draft = { ...data, currency: option.value };
      const account = next.accountId
        ? accounts.find((candidate) => candidate.id === next.accountId)
        : undefined;
      if (account === undefined || account.currency !== option.value) {
        // La cuenta ya no sirve con la moneda elegida: se pide otra. **No se
        // convierte** nada: la moneda la eligio la persona.
        next.accountId = null;
      }
      return this.continueDraft(manager, event, context, next, accounts);
    }
    const account = accounts.find((candidate) => candidate.id === option.value);
    if (account === undefined || account.currency !== data.currency) {
      // La cuenta ofrecida ya no sirve: se ofrecen las alternativas **actuales**.
      return this.reofferAccounts(manager, event, context, accounts, { ...data, accountId: null });
    }
    return this.continueDraft(manager, event, context, { ...data, accountId: account.id }, accounts);
  }

  /**
   * El borrador despues de elegir una opcion: se **revalida** y se muestra lo que
   * falte.
   *
   * - Si ya no falta nada: el resumen nuevo, con su boton de confirmar.
   * - Si falta la moneda o la cuenta: las opciones actuales, con el texto como
   *   alternativa.
   * - Si falta otra cosa: solo el texto, con el boton de descartar.
   */
  private async continueDraft(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
    next: Draft,
    accounts: AccountOption[],
  ): Promise<DraftActionResult> {
    const problems = validateDraft(next, accounts);
    if (problems.length === 0) {
      return this.saveDraftForAction(manager, event, context.draft, {
        draft: next,
        state: 'awaiting_confirmation',
        reply: confirmationReply(next, accounts),
      });
    }
    return this.saveDraftForAction(
      manager,
      event,
      context.draft,
      this.missingDetails(next, problems, accounts),
    );
  }

  /**
   * La cuenta ofrecida ya no sirve: se vuelven a ofrecer las alternativas **actuales**.
   *
   * Si no hay ninguna, se dice con honestidad y solo queda el boton de descartar: un
   * boton que no lleva a ninguna parte no se muestra.
   */
  private async reofferAccounts(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
    accounts: AccountOption[],
    draft: Draft,
  ): Promise<DraftActionResult> {
    const problems = validateDraft(draft, accounts);
    const offer = draftOffer(draft, accounts);
    if (offer === null || offer.kind !== 'account' || offer.options.length === 0) {
      return this.saveDraftForAction(manager, event, context.draft, {
        draft,
        state: 'awaiting_details',
        reply:
          offer !== null && offer.hidden
            ? unshowableAccountReply(problems, draft.currency)
            : noCompatibleAccountReply(problems, draft.currency),
      });
    }
    return this.saveDraftForAction(manager, event, context.draft, {
      draft,
      state: 'awaiting_details',
      reply: draftChoiceReply(
        problems,
        'account',
        offer.accounts,
        [ACCOUNT_UNAVAILABLE_NOTE, ...offerNotes(offer)],
        offerInstruction(offer),
      ),
      options: offer.options,
    });
  }

  /** Descartar el borrador de un prompt: no se registra nada. */
  private async cancelDraft(
    manager: EntityManager,
    event: CaptureEvent,
    context: DraftContext,
  ): Promise<DraftActionResult> {
    const draft = context.draft;
    const closed = await manager.getRepository(Capture).update(
      { id: draft.id, state: draft.state, promptEventId: context.prompt.id },
      { state: 'cancelled', sourceText: null, debtPayload: null },
    );
    if (closed.affected !== 1) {
      throw new ConflictError('La operacion pendiente ya no esta vigente.');
    }
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      { state: 'completed', reply: CANCELLED_REPLY, captureState: 'cancelled', movementId: null },
    );
    return { reply: CANCELLED_REPLY, buttons: [], notice: null, movementId: null };
  }

  /**
   * Una pulsacion de boton de correccion, **ya verificada por el transporte**: el
   * boton pulsado es exactamente uno de una entrega enviada a ese chat y ese usuario.
   *
   * Aqui se comprueba que la pulsacion pertenece a la **version vigente** de la
   * correccion (la clave del borrador es la del prompt pulsado), que el prompt es
   * de este chat y de la fase esperada, y que el ancla es de este chat. Un boton viejo
   * o de otra correccion no cambia nada.
   *
   * Cada transicion ocurre en **una sola transaccion**: relee el borrador, el prompt y
   * el ancla, escribe el resultado y cierra el evento.
   */
  async applyCorrectionAction(request: CorrectionActionRequest): Promise<CorrectionActionResult> {
    try {
      return await this.transactions.run(async (manager) => {
        const event = await this.findOrCreateEvent(manager, request.eventId, request.chatId);
        if (event.state === 'completed') {
          // La pulsacion ya se atendio: se reproduce su respuesta, sin repetir nada.
          return {
            reply: event.reply,
            buttons: correctionButtons(decodeMetadata(event.metadata)),
            notice: null,
          };
        }
        switch (request.action.type) {
          case 'start':
            return await this.startCorrection(manager, event, request);
          case 'cancel':
            return await this.cancelCorrection(manager, event, request);
          case 'amount':
            return await this.editCorrectionAmount(manager, event, request);
          case 'account':
            return await this.chooseCorrectionAccount(manager, event, request, request.action.index);
          case 'apply':
            return await this.applyCorrection(manager, event, request);
        }
      });
    } catch (error) {
      if (error instanceof FinancialError) {
        // Un rechazo de dominio es una respuesta **terminal**: reintentarla no
        // cambiaria nada. Se guarda durable en el evento, asi que el mismo evento
        // reproduce la misma respuesta y el transporte cierra la pulsacion.
        return await this.recordCorrectionFailure(request, error);
      }
      // Un fallo de infraestructura **no** es una respuesta: se propaga. La
      // transaccion se ha revertido (no queda ni el `void` ni el `register` a
      // medias, ni el borrador movido) y el transporte reintenta la pulsacion
      // pendiente, sin confirmarla: el mismo evento la completa cuando la base
      // vuelva a responder, y se escribe una sola vez.
      throw error;
    }
  }

  /**
   * La respuesta terminal de un rechazo de dominio: queda **guardada** en el evento,
   * de modo que el mismo evento la reproduce y no se reintenta nada.
   */
  private async recordCorrectionFailure(
    request: CorrectionActionRequest,
    error: unknown,
  ): Promise<CorrectionActionResult> {
    const message = safeErrorMessage(error);
    const reply = `No se pudo aplicar la correccion: ${message}`;
    await this.transactions.run(async (manager) => {
      const event = await this.findOrCreateEvent(manager, request.eventId, request.chatId);
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply, captureState: null, movementId: null, metadata: null },
      );
    });
    return { reply, buttons: [], notice: null };
  }

  /**
   * El boton de inicio: el boton `Corregir este gasto` del aviso de gasto
   * registrado. Se comprueba que el origen sea un gasto ordinario, sin revisar, y que
   * no haya ningun borrador vivo que pisar.
   */
  private async startCorrection(
    manager: EntityManager,
    event: CaptureEvent,
    request: CorrectionActionRequest,
  ): Promise<CorrectionActionResult> {
    const offer = await manager.getRepository(CaptureEvent).findOneBy({
      eventId: request.originEventId,
      chatId: request.chatId,
      state: 'completed',
    });
    const metadata = decodeMetadata(offer?.metadata ?? null);
    if (offer === null || offer.movementId === null || metadata === null || metadata.kind !== 'offer') {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const history = await this.financial.movementHistory(offer.movementId, manager).catch(() => null);
    const effective = history?.effective;
    if (
      effective === undefined ||
      effective.kind !== 'expense' ||
      effective.voided ||
      effective.revision !== 0
    ) {
      return this.closeEvent(manager, event, 'Ese gasto ya no se puede corregir.', null);
    }
    const pending = await manager.getRepository(Capture).findOneBy({
      chatId: request.chatId,
      state: In(['awaiting_details', 'awaiting_confirmation']),
    });
    if (pending !== null) {
      return this.closeEvent(
        manager,
        event,
        'Ya tienes una operacion pendiente: confirmala o descartala antes de corregir.',
        null,
      );
    }
    const origin = sourceKeyFor(request.chatId, offer.eventId);
    const prompt: CorrectionMetadata = { kind: 'amount', origin };
    const reply = CORRECTION_AMOUNT_REPLY;
    await manager.getRepository(Capture).save(
      manager.getRepository(Capture).create({
        chatId: request.chatId,
        // La version de la correccion es la del prompt que la emitio.
        sourceKey: sourceKeyFor(request.chatId, event.eventId),
        state: 'awaiting_details',
        kind: 'expense_correction',
        amount: null,
        currency: null,
        accountId: null,
        occurredOn: null,
        description: null,
        debtPayload: null,
        // El evento que ancla la correccion (B8): la oferta original.
        correctionTargetEventId: offer.id,
        sourceText: null,
      }),
    );
    await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_details');
    return { reply, buttons: correctionButtons(prompt), notice: null };
  }

  /**
   * El valor que responde el usuario tras el boton. Solo en la **fase de importe**:
   * es un valor exacto, sin inferencia y sin conversiones.
   *
   * El evento se crea **en la misma transaccion** que el borrador: si el guardado
   * falla, no queda evento a medias ni se pierde la propuesta; el reintento con el
   * mismo id vuelve a emitirla.
   */
  private async correctionValue(
    input: NormalizedRequest,
    pending: Capture,
  ): Promise<CaptureOutcome> {
    const outcome = await this.transactions.run(async (manager) => {
      const event = await this.findOrCreateEvent(manager, input.eventId, input.chatId);
      if (event.state === 'completed') {
        // El evento ya se atendio: se reproduce su respuesta, sin repetir nada.
        return {
          reply: event.reply ?? '',
          buttons: correctionButtons(decodeMetadata(event.metadata)),
          captureState: event.captureState,
          replayed: true,
          eventId: event.eventId,
        };
      }
      // El borrador se relee dentro de la transaccion: solo vale el que sigue vivo.
      const draft = await manager.getRepository(Capture).findOneBy({
        id: pending.id,
        chatId: input.chatId,
        kind: 'expense_correction',
        state: In(['awaiting_details', 'awaiting_confirmation']),
      });
      if (draft === null) {
        const reply = CORRECTION_UNAVAILABLE_REPLY;
        await this.closeEvent(manager, event, reply, null);
        return { reply, buttons: [], captureState: null, replayed: false, eventId: event.eventId };
      }
      const result = await this.applyCorrectionValue(manager, event, draft, input.text);
      return { ...result, replayed: false, eventId: event.eventId };
    });
    return {
      eventId: outcome.eventId,
      chatId: input.chatId,
      captureState: outcome.captureState,
      reply: outcome.reply,
      replayed: outcome.replayed,
      movementId: null,
    };
  }

  /** El valor leido y la fase siguiente, en la misma transaccion del evento. */
  private async applyCorrectionValue(
    manager: EntityManager,
    event: CaptureEvent,
    draft: Capture,
    text: string,
  ): Promise<{
    reply: string;
    buttons: TelegramButtonRows;
    captureState: CaptureState | null;
    notice: null;
  }> {
    if (draft.amount !== null) {
      // El texto llega en la fase de cuentas o en la de revision: no se fabrica un
      // menu ni una version nueva. Se pide el boton del mensaje anterior.
      const reply = CORRECTION_USE_BUTTONS_REPLY;
      const captureState = draft.state;
      await this.closeEvent(manager, event, reply, null, captureState);
      return { reply, buttons: [], captureState, notice: null };
    }
    const origin = await this.correctionOrigin(manager, draft);
    if (origin === null) {
      const reply = CORRECTION_UNAVAILABLE_REPLY;
      await this.closeEvent(manager, event, reply, null);
      return { reply, buttons: [], captureState: null, notice: null };
    }
    const parsed = parseCorrectionValue(text);
    if (parsed.kind === 'invalid') {
      // Un valor invalido no fabrica una version confirmable: se vuelve a pedir el
      // importe, que es la fase vigente.
      return this.repromptAmount(manager, event, draft, correctionProblemReply(parsed.problem), origin.sourceKey);
    }
    const history = await this.financial.movementHistory(origin.movementId, manager).catch(() => null);
    const current = history?.effective;
    if (current === undefined) {
      const reply = CORRECTION_UNAVAILABLE_REPLY;
      await this.closeEvent(manager, event, reply, null);
      return { reply, buttons: [], captureState: null, notice: null };
    }
    const currency = parsed.value.currency ?? current.currency;
    try {
      parseAmount(parsed.value.amount, currency);
    } catch (error) {
      const problem = error instanceof Error ? error.message : 'el importe no es valido';
      return this.repromptAmount(manager, event, draft, correctionProblemReply(problem), origin.sourceKey);
    }
    const accounts = (await this.activeAccounts(manager)).filter((account) => account.currency === currency);
    if (accounts.length === 0) {
      // Sin cuenta compatible no se toca el ledger: se pide otro dato.
      return this.repromptAmount(
        manager,
        event,
        draft,
        correctionProblemReply(`no hay ninguna cuenta activa en ${currency}`),
        origin.sourceKey,
      );
    }
    if (accounts.length > 1) {
      // Varias cuentas: el usuario elige con botones, sobre una lista guardada.
      const list = accounts.map((account) => ({ id: account.id, label: `${account.name} (${account.currency})` }));
      const prompt: CorrectionMetadata = { kind: 'accounts', origin: origin.sourceKey, accounts: list };
      const reply = CORRECTION_ACCOUNTS_REPLY;
      await this.bumpDraft(manager, draft, {
        amount: parsed.value.amount,
        currency,
        accountId: null,
        state: 'awaiting_details',
        sourceKey: sourceKeyFor(draft.chatId, event.eventId),
      });
      await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_details');
      return { reply, buttons: correctionButtons(prompt), captureState: 'awaiting_details', notice: null };
    }
    // Una sola cuenta compatible: se avanza a la revision.
    return this.prepareCorrectionReview(manager, event, draft, {
      amount: parsed.value.amount,
      currency,
      accountId: accounts[0]!.id,
      origin: {
        eventId: origin.eventId,
        movementId: origin.movementId,
        sourceKey: origin.sourceKey,
      },
    });
  }

  /**
   * Vuelve a pedir el importe: el prompt de importe se emite **de nuevo** en el evento
   * actual y el borrador pasa a esa version. El menu del mensaje nuevo es el vigente y
   * el del mensaje anterior, viejo.
   */
  private async repromptAmount(
    manager: EntityManager,
    event: CaptureEvent,
    draft: Capture,
    reply: string,
    origin: string,
  ): Promise<CorrectionTransition> {
    const prompt: CorrectionMetadata = { kind: 'amount', origin };
    await this.bumpDraft(manager, draft, {
      amount: null,
      currency: null,
      accountId: null,
      state: 'awaiting_details',
      sourceKey: sourceKeyFor(draft.chatId, event.eventId),
    });
    await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_details');
    return { reply, buttons: correctionButtons(prompt), captureState: 'awaiting_details', notice: null };
  }

  /**
   * El boton de cuenta: la opcion se elige **por indice** contra la lista que se
   * guardo con el prompt, y la cuenta se vuelve a validar (activa y con su moneda).
   */
  private async chooseCorrectionAccount(
    manager: EntityManager,
    event: CaptureEvent,
    request: CorrectionActionRequest,
    index: number,
  ): Promise<CorrectionActionResult> {
    const context = await this.correctionContext(manager, request, 'accounts');
    if (context === null) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const chosen = context.metadata.accounts?.[index];
    if (chosen === undefined) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const account = (await this.activeAccounts(manager)).find((candidate) => candidate.id === chosen.id);
    if (account === undefined || account.currency !== context.draft.currency) {
      // La cuenta ya no sirve: se vuelve al importe, sin emitir un teclado fantasma.
      const prompt: CorrectionMetadata = { kind: 'amount', origin: context.originKey };
      const reply = correctionProblemReply('la cuenta ya no esta disponible');
      await this.bumpDraft(manager, context.draft, {
        amount: null,
        currency: null,
        accountId: null,
        state: 'awaiting_details',
        sourceKey: sourceKeyFor(context.draft.chatId, event.eventId),
      });
      await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_details');
      return { reply, buttons: correctionButtons(prompt), notice: null };
    }
    return this.prepareCorrectionReview(manager, event, context.draft, {
      amount: context.draft.amount as string,
      currency: context.draft.currency as Currency,
      accountId: account.id,
      origin: {
        eventId: context.origin.eventId,
        movementId: context.movementId,
        sourceKey: context.originKey,
      },
    });
  }

  /** Editar el importe antes de aplicar: se vuelve a la fase de importe. */
  private async editCorrectionAmount(
    manager: EntityManager,
    event: CaptureEvent,
    request: CorrectionActionRequest,
  ): Promise<CorrectionActionResult> {
    const context = await this.correctionContext(manager, request, 'review');
    if (context === null) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const prompt: CorrectionMetadata = { kind: 'amount', origin: context.originKey };
    const reply = CORRECTION_AMOUNT_REPLY;
    await this.bumpDraft(manager, context.draft, {
      amount: null,
      currency: null,
      accountId: null,
      state: 'awaiting_details',
      sourceKey: sourceKeyFor(context.draft.chatId, event.eventId),
    });
    await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_details');
    return { reply, buttons: correctionButtons(prompt), notice: null };
  }

  /**
   * La revision: el antes y el despues, con la cuenta ya elegida. La vista previa es
   * del dominio (no escribe) y su resumen es la unica forma de aplicar.
   */
  private async prepareCorrectionReview(
    manager: EntityManager,
    event: CaptureEvent,
    draft: Capture,
    target: { amount: string; currency: Currency; accountId: string; origin: CorrectionOrigin },
  ): Promise<CorrectionTransition> {
    const sourceKey = sourceKeyFor(draft.chatId, event.eventId);
    let review: { before: string; after: string };
    let detail: { occurredOn: string; description: string | null } = { occurredOn: '', description: null };
    try {
      const preview = await this.financial.previewExpenseCorrection(
        {
          sourceKey,
          movementId: target.origin.movementId,
          accountId: target.accountId,
          currency: target.currency,
          amountMinor: parseAmount(target.amount, target.currency),
        },
        manager,
      );
      const names = await this.accountNames(manager);
      review = {
        before: `${formatAmount(preview.current.amountMinor, preview.current.currency)} ${preview.current.currency} en ${names.get(preview.current.accountId) ?? '(sin cuenta)'}`,
        after: `${formatAmount(preview.target.amountMinor, preview.target.currency)} ${preview.target.currency} en ${names.get(preview.target.accountId) ?? '(sin cuenta)'}`,
      };
      detail = {
        occurredOn: preview.current.occurredOn,
        description: preview.current.description,
      };
    } catch (error) {
      if (!(error instanceof FinancialError)) {
        // Un fallo que no es de dominio no se responde: la transaccion se revierte,
        // el borrador sigue como estaba y el mismo evento se puede reintentar.
        throw error;
      }
      const message = safeErrorMessage(error);
      const reply = `No se pudo preparar la correccion: ${message}`;
      await this.closeEvent(manager, event, reply, null);
      return { reply, buttons: [], captureState: null, notice: null };
    }
    const prompt: CorrectionMetadata = { kind: 'review', origin: target.origin.sourceKey, review };
    const reply = correctionReviewReply(review, {
      occurredOn: detail.occurredOn,
      description: detail.description,
    });
    await this.bumpDraft(manager, draft, {
      amount: target.amount,
      currency: target.currency,
      accountId: target.accountId,
      state: 'awaiting_confirmation',
      sourceKey,
    });
    await this.closeEvent(manager, event, reply, encodeMetadata(prompt), 'awaiting_confirmation');
    return { reply, buttons: correctionButtons(prompt), captureState: 'awaiting_confirmation', notice: null };
  }

  /**
   * Aplicar la correccion: el dominio escribe, y el borrador y el evento se cierran en
   * la **misma transaccion**. Si algo falla, no queda ni `void` ni `register` a medias.
   */
  private async applyCorrection(
    manager: EntityManager,
    event: CaptureEvent,
    request: CorrectionActionRequest,
  ): Promise<CorrectionActionResult> {
    const context = await this.correctionContext(manager, request, 'review');
    if (context === null) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const draft = context.draft;
    const amount = draft.amount;
    const currency = draft.currency;
    const accountId = draft.accountId;
    if (amount === null || currency === null || accountId === null || !isCurrency(currency)) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    // El resumen tiene que ser coherente con **esta** version: el importe exacto y la
    // cuenta elegida.
    try {
      parseAmount(amount, currency);
    } catch {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const account = (await this.activeAccounts(manager)).find((candidate) => candidate.id === accountId);
    if (account === undefined || account.currency !== currency) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const result = await this.financial.correctExpense(
      {
        // La clave del resumen: la version vigente.
        sourceKey: draft.sourceKey,
        movementId: context.movementId,
        accountId,
        currency,
        amountMinor: parseAmount(amount, currency),
      },
      manager,
    );
    const closed = await manager.getRepository(Capture).update(
      { id: draft.id, state: 'awaiting_confirmation', sourceKey: draft.sourceKey },
      {
        state: 'registered',
        sourceText: null,
        correctionTargetEventId: null,
        amount: null,
        currency: null,
        accountId: null,
        occurredOn: null,
        description: null,
      },
    );
    if (closed.affected !== 1) {
      throw new ConflictError('La correccion pendiente ya no esta vigente.');
    }
    const reply = CORRECTION_APPLIED_REPLY;
    await this.closeEvent(manager, event, reply, null, 'registered', result.movementId);
    return { reply, buttons: [], notice: null };
  }

  /** Cancelar la correccion: el borrador se descarta y no se toca el ledger. */
  private async cancelCorrection(
    manager: EntityManager,
    event: CaptureEvent,
    request: CorrectionActionRequest,
  ): Promise<CorrectionActionResult> {
    const context = await this.correctionContext(manager, request, null);
    if (context === null) {
      return this.closeEvent(manager, event, CORRECTION_UNAVAILABLE_REPLY, null);
    }
    const closed = await manager.getRepository(Capture).update(
      { id: context.draft.id, state: context.draft.state, sourceKey: context.draft.sourceKey },
      {
        state: 'cancelled',
        sourceText: null,
        debtPayload: null,
        correctionTargetEventId: null,
        amount: null,
        currency: null,
        accountId: null,
        occurredOn: null,
        description: null,
      },
    );
    if (closed.affected !== 1) {
      throw new ConflictError('La correccion pendiente ya no esta vigente.');
    }
    const reply = CORRECTION_CANCELLED_REPLY;
    await this.closeEvent(manager, event, reply, null, 'cancelled');
    return { reply, buttons: [], notice: null };
  }

  /**
   * El contexto de una pulsacion: el borrador **de esa version**, el prompt vigente
   * de este chat y el ancla de este chat. `null` si algo no encaja: el boton es viejo
   * o no es de esta correccion, y no se toca nada.
   */
  private async correctionContext(
    manager: EntityManager,
    request: CorrectionActionRequest,
    phase: 'amount' | 'accounts' | 'review' | null,
  ): Promise<CorrectionContext | null> {
    const prompt = await manager.getRepository(CaptureEvent).findOneBy({
      eventId: request.originEventId,
      chatId: request.chatId,
      state: 'completed',
    });
    if (prompt === null) {
      return null;
    }
    const metadata = decodeMetadata(prompt.metadata);
    if (metadata === null || (phase !== null && metadata.kind !== phase)) {
      return null;
    }
    const draft = await manager.getRepository(Capture).findOneBy({
      chatId: request.chatId,
      kind: 'expense_correction',
      // Solo el borrador vivo: uno ya aplicado o descartado no admite pulsaciones.
      state: In(['awaiting_details', 'awaiting_confirmation']),
      // La version vigente: la del prompt pulsado.
      sourceKey: sourceKeyFor(request.chatId, request.originEventId),
    });
    if (draft === null) {
      return null;
    }
    const origin = await this.correctionOrigin(manager, draft);
    if (origin === null || origin.sourceKey !== metadata.origin) {
      return null;
    }
    return { draft, prompt, metadata, origin: origin.event, movementId: origin.movementId, originKey: origin.sourceKey };
  }

  /** El origen de la correccion: el evento que la ofrecio y su gasto. */
  private async correctionOrigin(
    manager: EntityManager,
    draft: Capture,
  ): Promise<(CorrectionOrigin & { event: CaptureEvent }) | null> {
    if (draft.correctionTargetEventId === null) {
      return null;
    }
    const event = await manager.getRepository(CaptureEvent).findOneBy({
      id: draft.correctionTargetEventId,
      chatId: draft.chatId,
      state: 'completed',
    });
    if (event === null || event.movementId === null) {
      return null;
    }
    return {
      event,
      eventId: event.eventId,
      movementId: event.movementId,
      sourceKey: sourceKeyFor(draft.chatId, event.eventId),
    };
  }

  /**
   * Actualiza el borrador a una **nueva version**: su `sourceKey` es el del evento que
   * emite el prompt. El guardado es condicional: si el borrador cambio entre la
   * lectura y aqui, no se guarda nada.
   */
  private async bumpDraft(
    manager: EntityManager,
    draft: Capture,
    values: {
      amount: string | null;
      currency: Currency | null;
      accountId: string | null;
      state: CaptureState;
      sourceKey: string;
    },
  ): Promise<void> {
    const updated = await manager.getRepository(Capture).update(
      { id: draft.id, state: draft.state, sourceKey: draft.sourceKey },
      { ...values, kind: 'expense_correction' },
    );
    if (updated.affected !== 1) {
      throw new ConflictError('La correccion pendiente ya no esta vigente.');
    }
  }

  /** Los nombres de las cuentas, para el resumen (nunca identificadores). */
  private async accountNames(manager: EntityManager): Promise<Map<string, string>> {
    const accounts = await manager.getRepository(Account).find();
    return new Map(accounts.map((account) => [account.id, account.name]));
  }

  /** Cierra el evento de una transicion (o de una pulsacion que no cambia nada). */
  private async closeEvent(
    manager: EntityManager,
    event: CaptureEvent,
    reply: string,
    metadata: string | null,
    captureState: CaptureState | null = null,
    movementId: string | null = null,
  ): Promise<CorrectionActionResult> {
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      { state: 'completed', reply, captureState, movementId, metadata },
    );
    return { reply, buttons: this.buttonsOf(metadata), notice: null };
  }

  /** El evento de la pulsacion: se busca y, si no existe, se crea en la transaccion. */
  private async findOrCreateEvent(
    manager: EntityManager,
    eventId: string,
    chatId: string,
  ): Promise<CaptureEvent> {
    const repository = manager.getRepository(CaptureEvent);
    const existing = await repository.findOneBy({
      eventId,
      chatId,
    });
    if (existing) {
      return existing;
    }
    return repository.save(
      repository.create({
        eventId,
        chatId,
        state: 'processing',
        reply: null,
        captureState: null,
        movementId: null,
        metadata: null,
      }),
    );
  }

  /**
   * La evidencia que hace falta para confirmar **por texto**: el prompt del borrador
   * tiene que haber llegado al chat con su boton de confirmar.
   *
   * Solo se pide si el borrador tiene un prompt (los anteriores al puntero no lo
   * tienen) y si el transporte sabe comprobarla. Sin evidencia no se toca el
   * borrador: se responde con honestidad.
   */
  private evidenceOf(
    pending: Capture,
    input: NormalizedRequest,
  ): ((manager: EntityManager) => Promise<boolean>) | null {
    if (pending.promptEventId === null || input.promptShown === null) {
      return null;
    }
    const loader = input.promptShown;
    const promptEventId = pending.promptEventId;
    return (manager) => loader(manager, promptEventId);
  }

  /**
   * Cierra el evento de una confirmacion **sin evidencia**: el borrador no se toca y
   * se responde con honestidad (no se registro nada).
   */
  private async closeWithoutEvidence(
    manager: EntityManager,
    event: CaptureEvent,
    pending: Capture,
  ): Promise<void> {
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      {
        state: 'completed',
        reply: NO_SUMMARY_SEEN_REPLY,
        captureState: pending.state,
        movementId: null,
        metadata: null,
      },
    );
  }

  private async confirm(event: CaptureEvent, input: NormalizedRequest): Promise<CaptureOutcome> {
    const pending = await this.findPendingCapture(input.chatId);
    if (!pending) {
      return this.complete(event, input, null, NOTHING_TO_CONFIRM_REPLY);
    }
    if (pending.kind === 'expense_correction') {
      // Un `/confirm` sobre un borrador correctivo no aplica nada: la correccion se
      // aplica con su boton, en el resumen que el usuario ya vio.
      return this.confirmCorrection(event, input, pending);
    }
    if (pending.state !== 'awaiting_confirmation') {
      // El borrador no tiene un resumen vigente: hay que volver a enviarlo para verlo.
      return this.complete(event, input, 'awaiting_details', NOT_READY_REPLY);
    }
    if (pending.kind === 'debt_create' || pending.kind === 'debt_settle') {
      return this.confirmDebt(event, input, pending);
    }
    const accounts = await this.activeAccounts();
    const draft = draftOf(pending);
    const defaultDate = dateInTimeZone(input.receivedAt, DEFAULT_TIME_ZONE);
    const problems = validateDraft(draft, accounts);
    if (problems.length > 0) {
      return this.saveDraft(event, input, pending, this.missingDetails(draft, problems, accounts));
    }

    try {
      const reply = await this.transactions.run(async (manager) => {
        // La evidencia se comprueba **dentro** de la transaccion del registro: no se
        // registra nada sin que el prompt haya llegado al chat.
        const evidence = this.evidenceOf(pending, input);
        if (evidence !== null && !(await evidence(manager))) {
          await this.closeWithoutEvidence(manager, event, pending);
          return null;
        }
        return this.registerDraft(manager, event, pending, accounts, defaultDate, null);
      });
      if (reply === null) {
        // Sin evidencia: el borrador sigue vivo y no se registro nada.
        return {
          eventId: input.eventId,
          chatId: input.chatId,
          captureState: pending.state,
          reply: NO_SUMMARY_SEEN_REPLY,
          replayed: false,
          movementId: null,
        };
      }
      return {
        eventId: input.eventId,
        chatId: input.chatId,
        captureState: 'registered',
        reply: reply.message,
        replayed: false,
        movementId: reply.movementId,
      };
    } catch (error) {
      // La transaccion se revirtio: no hay movimiento. El borrador sigue vivo y se
      // vuelve a pedir lo que falte. Solo se muestran los errores de dominio conocidos;
      // cualquier otro fallo se informa de forma generica para no filtrar detalles
      // internos de la base de datos.
      const message = safeErrorMessage(error);
      return this.saveDraft(
        event,
        input,
        pending,
        this.rejectionOf(pending, `No se pudo registrar la operacion: ${message}`, false),
      );
    }
  }

  /**
  /**
   * Un `/confirm` sobre un borrador correctivo **no aplica nada**: la correccion se
   * aplica con su boton, en el resumen que el usuario vio. Aqui solo se explica.
   */
  private async confirmCorrection(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture,
  ): Promise<CaptureOutcome> {
    return this.complete(event, input, pending.state, CORRECTION_CONFIRM_INERT_REPLY);
  }


  private async confirmDebt(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture,
  ): Promise<CaptureOutcome> {
    const accounts = await this.activeAccounts();
    const draft = draftOf(pending);
    const debt = draft.debt;
    if (debt === null) {
      // El borrador guardado no se pudo leer: no se adivina nada.
      return this.saveDraft(event, input, pending, {
        draft: emptyDraft(),
        state: 'awaiting_details',
        reply: BROKEN_DEBT_DRAFT_REPLY,
      });
    }
    const problems = validateDebtDraft(draft, accounts);
    if (problems.length > 0) {
      const title =
        draft.kind === 'debt_create'
          ? 'Faltan datos para registrar la deuda:'
          : 'Faltan datos para registrar el pago:';
      // Un pago total sin autorizacion vigente no se queda guardado como tal: la
      // invalidacion se persiste para que el borrador no pueda volver a confirmar.
      return this.saveDraft(event, input, pending, {
        draft: withoutFullAuthorization(draft),
        state: 'awaiting_details',
        reply: detailsReply(problems, accounts, title),
      });
    }

    try {
      const result = await this.transactions.run(async (manager) => {
        // La evidencia se comprueba **dentro** de la transaccion del registro: no se
        // registra nada sin que el prompt haya llegado al chat.
        const evidence = this.evidenceOf(pending, input);
        if (evidence !== null && !(await evidence(manager))) {
          await this.closeWithoutEvidence(manager, event, pending);
          return null;
        }
        const minor = parseAmount(draft.amount as string, draft.currency as Currency);
        const expected =
          draft.kind === 'debt_settle' ? BigInt(debt.expectedOutstandingMinor as string) : null;
        return this.registerDebtDraft(manager, event, {
          pending,
          draft,
          debt,
          minor,
          expected,
          vigente: null,
        });
      });
      if (result === null) {
        // Sin evidencia: el borrador sigue vivo y no se registro nada.
        return {
          eventId: input.eventId,
          chatId: input.chatId,
          captureState: pending.state,
          reply: NO_SUMMARY_SEEN_REPLY,
          replayed: false,
          movementId: null,
        };
      }
      return {
        eventId: input.eventId,
        chatId: input.chatId,
        captureState: 'registered',
        reply: result.message,
        replayed: false,
        movementId: result.movementId,
      };
    } catch (error) {
      const message = await this.debtCapture.errorMessage(error, draft);
      return this.saveDraft(
        event,
        input,
        pending,
        this.rejectionOf(pending, `No se pudo registrar la operacion: ${message}`, false),
      );
    }
  }

  /** Descarta el borrador vivo sin registrar nada. */
  private async cancel(event: CaptureEvent, input: NormalizedRequest): Promise<CaptureOutcome> {
    const pending = await this.findPendingCapture(input.chatId);
    if (!pending) {
      return this.complete(event, input, null, NOTHING_TO_CANCEL_REPLY);
    }
    await this.transactions.run(async (manager) => {
      await this.cancelPending(input.chatId, manager);
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply: CANCELLED_REPLY, captureState: 'cancelled', movementId: null },
      );
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState: 'cancelled',
      reply: CANCELLED_REPLY,
      replayed: false,
      movementId: null,
    };
  }

  /**
   * El guardado del borrador dentro de la transaccion de una **pulsacion**: el
   * borrador pasa a la fase que corresponda y este prompt queda como el vigente, con
   * su teclado guardado junto a la respuesta.
   */
  private async saveDraftForAction(
    manager: EntityManager,
    event: CaptureEvent,
    pending: Capture,
    result: DraftResult,
  ): Promise<DraftActionResult> {
    await this.saveDraftIn(manager, event, pending.chatId, pending, result, null);
    return {
      reply: result.reply,
      buttons: draftPromptButtons(draftPromptFor(result.state, result.options ?? [])),
      notice: null,
      movementId: null,
    };
  }

  /** Crea o actualiza el borrador de la conversacion y cierra el evento en una transaccion. */
  private async saveDraft(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture | null,
    result: DraftResult,
  ): Promise<CaptureOutcome> {
    const { state, reply } = result;
    await this.transactions.run(async (manager) => {
      await this.saveDraftIn(manager, event, input.chatId, pending, result, input.text);
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState: state,
      reply,
      replayed: false,
      movementId: null,
    };
  }

  /**
   * El guardado del borrador, **dentro de la transaccion que se le da**: el borrador y
   * el evento se escriben juntos, y el prompt que se acaba de emitir pasa a ser el
   * vigente del borrador (su `promptEventId`) y queda guardado **con** la respuesta,
   * para que sus botones se puedan reproducir tal cual estaban.
   */
  private async saveDraftIn(
    manager: EntityManager,
    event: CaptureEvent,
    chatId: string,
    pending: Capture | null,
    result: DraftResult,
    sourceText: string | null,
  ): Promise<void> {
    const { draft, state, reply } = result;
    const repository = manager.getRepository(Capture);
    // Lo que no aplica al borrador se limpia: al cambiar de una operacion ordinaria a
    // una deuda (o al reves) no queda nada del borrador anterior.
    const values = {
      state,
      kind: draft.kind,
      amount: draft.amount,
      // Solo se persisten monedas soportadas: el resto se vuelve a pedir.
      currency: isCurrency(draft.currency) ? draft.currency : null,
      accountId: draft.accountId,
      occurredOn: draft.occurredOn,
      description: draft.description,
      debtPayload: draft.debt === null ? null : serializeDebtDraft(draft.debt),
      // Un borrador normal no ancla ninguna correccion.
      correctionTargetEventId: null,
      // La version vigente: el prompt que se acaba de emitir.
      promptEventId: event.id,
    };
    if (pending) {
      await repository.update({ id: pending.id }, values);
    } else {
      await repository.save(
        repository.create({
          chatId,
          sourceKey: sourceKeyFor(chatId, event.eventId),
          ...values,
          sourceText: (sourceText ?? '').slice(0, MAX_SOURCE_TEXT_LENGTH),
        }),
      );
    }
    await manager.getRepository(CaptureEvent).update(
      { id: event.id },
      {
        state: 'completed',
        reply,
        captureState: state,
        movementId: null,
        // El teclado del prompt: las opciones que se ofrecen y descartar si todavia
        // faltan datos, o confirmar y descartar si el borrador ya esta completo.
        metadata: encodeDraftPrompt(draftPromptFor(state, result.options ?? [])),
      },
    );
  }

  /** Descarta el borrador: el mensaje no se puede registrar. */
  private async discard(
    event: CaptureEvent,
    input: NormalizedRequest,
    pending: Capture | null,
    reply: string,
  ): Promise<CaptureOutcome> {
    await this.transactions.run(async (manager) => {
      if (pending) {
        await manager.getRepository(Capture).update(
          { id: pending.id },
          { state: 'unsupported', sourceText: null, debtPayload: null },
        );
      }
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply, captureState: 'unsupported', movementId: null },
      );
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState: 'unsupported',
      reply,
      replayed: false,
      movementId: null,
    };
  }

  /** Cierra el evento sin tocar el borrador de la conversacion. */
  private async complete(
    event: CaptureEvent,
    input: NormalizedRequest,
    captureState: CaptureState | null,
    reply: string,
  ): Promise<CaptureOutcome> {
    await this.transactions.run(async (manager) => {
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'completed', reply, captureState, movementId: null },
      );
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState,
      reply,
      replayed: false,
      movementId: null,
    };
  }

  /**
   * Marca el evento como incierto: no se reintenta solo.
   *
   * El borrador vivo de la conversacion se cancela en la misma transaccion: si la
   * correccion fallo, un `/confirm` posterior no puede confirmar el borrador
   * anterior (razon de seguridad financiera). El usuario tiene que volver a enviar
   * la operacion completa.
   */
  private async markUncertain(
    event: CaptureEvent,
    input: NormalizedRequest,
    reply: string,
  ): Promise<CaptureOutcome> {
    const message = `${reply}\n\n${RESEND_REPLY}`;
    await this.transactions.run(async (manager) => {
      await this.cancelPending(input.chatId, manager);
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        { state: 'uncertain', reply: message },
      );
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState: null,
      reply: message,
      replayed: false,
      movementId: null,
    };
  }

  /**
   * El evento queda **leyendo** el contexto: la consulta de seguimiento esta en
   * curso. Si el proceso se cae aqui, la reentrada ve este estado y completa la
   * respuesta sin volver a llamar al proveedor.
   */
  private async markReading(event: CaptureEvent): Promise<void> {
    await this.transactions.run(async (manager) => {
      await manager.getRepository(CaptureEvent).update({ id: event.id }, { state: 'reading' });
    });
  }

  /**
   * La consulta de seguimiento quedo interrumpida: se completa **sin volver a gastar**
   * y **sin tocar el borrador** (a diferencia del evento 'processing', que cancela el
   * borrador porque era una correccion que no se pudo interpretar).
   *
   * La respuesta pide repetir la pregunta con la persona.
   */
  private async recoverReading(event: CaptureEvent, input: NormalizedRequest): Promise<CaptureOutcome> {
    await this.transactions.run(async (manager) => {
      await manager.getRepository(CaptureEvent).update(
        { id: event.id },
        {
          state: 'completed',
          reply: FOLLOW_UP_REFORMULATE_REPLY,
          captureState: null,
          movementId: null,
        },
      );
    });
    return {
      eventId: input.eventId,
      chatId: input.chatId,
      captureState: null,
      reply: FOLLOW_UP_REFORMULATE_REPLY,
      replayed: false,
      movementId: null,
    };
  }

  /**
   * Crea el evento con el estado con el que **nace**.
   *
   * La pregunta de lectura nace en 'reading': no hay un paso transitorio por
   * 'processing', asi que una interrupcion (o un fallo) despues de esta escritura
   * deja el evento en 'reading' y la reentrada completa la respuesta **sin volver a
   * clasificar ni gastar** y sin tocar el borrador.
   */
  private async createEvent(input: NormalizedRequest, state: CaptureEventState): Promise<CaptureEvent> {
    return this.transactions.run(async (manager) => {
      const repository = manager.getRepository(CaptureEvent);
      return repository.save(
        repository.create({
          eventId: input.eventId,
          chatId: input.chatId,
          state,
          reply: null,
          captureState: null,
          movementId: null,
        }),
      );
    });
  }

  private async findEvent(eventId: string, chatId: string): Promise<CaptureEvent | null> {
    return this.dataSource.getRepository(CaptureEvent).findOneBy({ eventId, chatId });
  }

  private async findPendingCapture(chatId: string): Promise<Capture | null> {
    return this.dataSource.getRepository(Capture).findOne({
      where: [
        { chatId, state: 'awaiting_details' },
        { chatId, state: 'awaiting_confirmation' },
      ],
    });
  }

  /** El borrador vivo de la conversacion, con su estado. */
  private pendingOf(pending: Capture): PendingDraft {
    return { draft: draftOf(pending), state: pending.state };
  }

  private async activeAccounts(manager?: EntityManager): Promise<AccountOption[]> {
    const repository = manager
      ? manager.getRepository(Account)
      : this.dataSource.getRepository(Account);
    const accounts = await repository.find({
      where: { active: true },
      order: { name: 'ASC' },
    });
    return accounts.map((account) => ({
      id: account.id,
      name: account.name,
      currency: account.currency,
    }));
  }
}

function normalizeRequest(request: CaptureRequest): NormalizedRequest {
  const eventId = requireText(request?.eventId, 'eventId', 200);
  const chatId = requireText(request?.chatId, 'chatId', 200);
  const receivedAt = requireText(request?.receivedAt, 'receivedAt', 64);
  const instant = new Date(receivedAt);
  if (Number.isNaN(instant.getTime())) {
    throw new ValidationError('El campo "receivedAt" debe ser una marca de tiempo valida.');
  }
  return {
    eventId,
    chatId,
    text: typeof request?.text === 'string' ? request.text : '',
    receivedAt: instant,
    history: request?.history ?? null,
    promptShown: request?.promptShown ?? null,
  };
}

function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`El campo "${field}" es obligatorio.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`El campo "${field}" es obligatorio.`);
  }
  if (trimmed.length > maxLength) {
    throw new ValidationError(`El campo "${field}" supera los ${maxLength} caracteres.`);
  }
  return trimmed;
}

/** `/confirm` y `/cancel` se atienden sin llamar al modelo. */
function detectCommand(text: string): 'confirm' | 'cancel' | null {
  const trimmed = text.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  const [first] = trimmed.split(/\s+/);
  const command = first?.split('@')[0];
  if (command === '/confirm') {
    return 'confirm';
  }
  if (command === '/cancel') {
    return 'cancel';
  }
  return null;
}

function replay(event: CaptureEvent): CaptureOutcome {
  return {
    eventId: event.eventId,
    chatId: event.chatId,
    captureState: event.captureState,
    reply: event.reply ?? 'El evento ya fue procesado.',
    replayed: true,
    movementId: event.movementId,
  };
}

/**
 * Que falta en un borrador **ordinario** (un gasto o un ingreso) y las opciones que se
 * ofrecen.
 *
 * La **moneda va primero**: sin ella no se puede saber que cuentas sirven. Las cuentas
 * que se ofrecen son **solo las activas de esa moneda exacta**: una cuenta de otra
 * moneda no puede llegar a un registro, asi que no se ofrece (y el menu no las
 * mezcla).
 *
 * La moneda que escribio la persona **no se convierte ni se propone cambiar**: si ya es
 * valida, se buscan cuentas de esa moneda (aunque no haya ninguna) y no se ofrece
 * cambiar de moneda para forzar una cuenta.
 *
 * Dos limites, ambos antes de persistir la lista:
 *
 * - Un nombre que el saneado **mutilaria** (una clave o un identificador dentro) no se
 *   ofrece: el usuario no podria confirmar ese resumen. La cuenta no se renombra ni se
 *   oculta: sigue pudiendo elegirla por texto.
 * - Se ofrecen como mucho `MAX_ACCOUNT_OPTIONS` cuentas, en el orden de siempre. Si
 *   hay mas, se avisa y la via textual sigue siendo la alternativa.
 *
 * `null` si no falta la moneda ni la cuenta (o si el borrador no es ordinario): en ese
 * caso no hay nada que elegir con botones.
 */
function draftOffer(draft: Draft, accounts: AccountOption[]): DraftOffer | null {
  if (draft.kind !== 'expense' && draft.kind !== 'income') {
    return null;
  }
  if (draft.currency === null || !isCurrency(draft.currency)) {
    return {
      kind: 'currency',
      options: CURRENCY_CODES.map((code) => ({ kind: 'currency', label: code, value: code })),
      accounts: [],
      truncated: false,
      hidden: false,
    };
  }
  const account = draft.accountId
    ? accounts.find((candidate) => candidate.id === draft.accountId)
    : undefined;
  if (account !== undefined && account.currency === draft.currency) {
    // La cuenta sirve: no hay nada que elegir.
    return null;
  }
  const compatible = accounts.filter((candidate) => candidate.currency === draft.currency);
  const showable = compatible.filter((candidate) => canShowText(candidate.name));
  const hidden = showable.length !== compatible.length;
  const truncated = showable.length > MAX_ACCOUNT_OPTIONS;
  const offered = showable.slice(0, MAX_ACCOUNT_OPTIONS);
  return {
    kind: 'account',
    // El nombre va **tal cual** (con sus espacios y su puntuacion): es lo que
    // identifica la cuenta.
    options: offered.map((candidate) => ({
      kind: 'account',
      label: candidate.name,
      value: candidate.id,
    })),
    // La lista del texto solo va cuando es **entera**: si esta cortada o hay nombres
    // ocultos, repetirla haria creer que esas son todas.
    accounts: truncated || hidden ? [] : showable,
    truncated,
    hidden,
  };
}

/** Los avisos honestos de lo que la lista de cuentas no muestra. */
function offerNotes(offer: DraftOffer): string[] {
  const notes: string[] = [];
  if (offer.truncated) {
    notes.push(ACCOUNT_LIST_TRUNCATED_NOTE);
  }
  if (offer.hidden) {
    notes.push(ACCOUNT_HIDDEN_NOTE);
  }
  return notes;
}

/**
 * La instruccion del prompt: elegir con un boton (o escribirlo) mientras la lista
 * este entera y sea mostrable.
 *
 * Si la lista esta **cortada** o hay nombres **ocultos**, la via real es la CLI:
 * escribir el nombre no resuelve una cuenta que no esta en el listado (el modelo
 * puede no conocerla) ni una cuyo nombre se suprime al salir.
 */
function offerInstruction(offer: DraftOffer): string | undefined {
  return offer.truncated || offer.hidden ? ACCOUNT_CLI_WITH_BUTTONS_INSTRUCTION : undefined;
}

/**
 * El importe de un borrador de deuda y el pendiente congelado del pago, en unidades
 * menores. `null` si el importe no sirve: el borrador esta roto y no se registra nada.
 */
function readAmounts(
  draft: Draft,
  debt: DebtDraft,
): { minor: bigint; expected: bigint | null } | null {
  try {
    const minor = parseAmount(draft.amount as string, draft.currency as Currency);
    const expected =
      debt.expectedOutstandingMinor === null ? null : BigInt(debt.expectedOutstandingMinor);
    return { minor, expected };
  } catch {
    return null;
  }
}
