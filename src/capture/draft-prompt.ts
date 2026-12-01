import { TelegramButtonRows } from '../telegram/telegram-buttons';

/**
 * Los botones de un prompt de borrador **normal** (gasto, ingreso o deuda) y los
 * metadatos que los describen.
 *
 * Son **aparte** de los botones de correccion: los datos de este flujo llevan el
 * prefijo `cap:` y los de la correccion `corr:`, asi que un boton nunca se confunde
 * con el de otro.
 *
 * Los metadatos van **con la respuesta** del evento, como los de la correccion: se
 * guardan en la misma transaccion, para que el teclado se pueda reproducir tal cual
 * estaba, sin reconstruirlo con los datos de ahora.
 *
 * Cuando al borrador le falta la moneda o la cuenta, el prompt **ofrece opciones**
 * (la lista guardada con el): elegir una completa el borrador y nunca registra nada.
 */

/** Lo que significa un boton de un prompt de borrador. */
export type DraftAction =
  | { type: 'confirm' }
  | { type: 'cancel' }
  | { type: 'currency'; index: number }
  | { type: 'account'; index: number };

/** El boton que **registra** la operacion del resumen. */
export const CONFIRM_BUTTON = 'cap:confirm';

/** El boton que **descarta** la operacion pendiente. */
export const CANCEL_BUTTON = 'cap:cancel';

/** Que clase de dato elige una opcion del prompt. */
export type DraftOptionKind = 'currency' | 'account';

/**
 * Una opcion que el prompt ofrece: la moneda o la cuenta.
 *
 * `label` es lo que ve la persona: el codigo de la moneda o el **nombre exacto** de la
 * cuenta (con sus espacios y su puntuacion). `value` es **opaco** (el codigo o el id de
 * la cuenta): no sale al chat, solo se usa para aplicar la eleccion.
 */
export interface DraftOption {
  kind: DraftOptionKind;
  label: string;
  value: string;
}

/**
 * La fase del prompt: hay un resumen vigente (`confirm`) o faltan datos (`details`).
 *
 * Sin resumen no hay nada que confirmar: el prompt solo ofrece descartar (y, si el
 * borrador le falta la moneda o la cuenta, elegir una de ellas).
 */
export type DraftPromptPhase = 'confirm' | 'details';

/**
 * Los metadatos de un prompt de borrador: que botones ofrecio y en que fase.
 *
 * En la fase de "faltan datos" puede además ofrecer **opciones** (la moneda o la
 * cuenta). Son la **foto** del prompt: se guardan con el, no se reconstruyen con los
 * datos de ahora. Una pulsacion solo vale si su indice es el de esa lista.
 */
export interface DraftPromptMetadata {
  kind: 'draft';
  phase: DraftPromptPhase;
  /** Las opciones que se ofrecen, en orden. Solo en la fase de "faltan datos". */
  options?: DraftOption[];
}

/**
 * Los metadatos del prompt de un borrador en un estado dado: con resumen vigente se
 * puede confirmar; sin el, solo se puede descartar (y, si el prompt ofrece opciones,
 * elegir una de ellas).
 */
export function draftPromptFor(
  state: 'awaiting_details' | 'awaiting_confirmation',
  options: DraftOption[] = [],
): DraftPromptMetadata {
  return {
    kind: 'draft',
    phase: state === 'awaiting_confirmation' ? 'confirm' : 'details',
    ...(options.length > 0 ? { options } : {}),
  };
}

/**
 * La accion de un boton de borrador, o `null` si el boton no es de este flujo.
 *
 * Los datos son **opacos**: la autoridad sobre a que prompt pertenece el boton la
 * tiene el transporte (que comprueba que es un boton exacto de una entrega ya
 * enviada) y la captura (que comprueba que ese prompt es el vigente).
 *
 * El indice de un boton de **elegir** es la posicion en la lista guardada con el
 * prompt: no el de una cuenta viva.
 */
export function draftActionOf(data: string): DraftAction | null {
  switch (data) {
    case CONFIRM_BUTTON:
      return { type: 'confirm' };
    case CANCEL_BUTTON:
      return { type: 'cancel' };
    default: {
      const match = /^cap:(moneda|cuenta):(\d{1,3})$/.exec(data);
      if (match === null) {
        return null;
      }
      const index = Number(match[2]);
      if (!Number.isSafeInteger(index) || index < 0) {
        return null;
      }
      return match[1] === 'moneda'
        ? { type: 'currency', index }
        : { type: 'account', index };
    }
  }
}

/**
 * Los botones de un prompt de borrador: confirmar y descartar, o las opciones que se
 * ofrecen (con descartar al final) si todavia faltan datos.
 */
export function draftPromptButtons(metadata: DraftPromptMetadata | null): TelegramButtonRows {
  if (metadata === null) {
    return [];
  }
  if (metadata.phase === 'details') {
    const options = metadata.options ?? [];
    return [
      ...options.map((option, index) => [
        { text: option.label, data: optionData(option, index) },
      ]),
      [{ text: 'Cancelar', data: CANCEL_BUTTON }],
    ];
  }
  return [
    [
      { text: 'Confirmar', data: CONFIRM_BUTTON },
      { text: 'Cancelar', data: CANCEL_BUTTON },
    ],
  ];
}

/** Los datos del boton de una opcion: la clase y la posicion en la lista del prompt. */
function optionData(option: DraftOption, index: number): string {
  return option.kind === 'currency' ? `cap:moneda:${index}` : `cap:cuenta:${index}`;
}

/** Escribe los metadatos de un prompt de borrador. */
export function encodeDraftPrompt(metadata: DraftPromptMetadata): string {
  return JSON.stringify(metadata);
}

/**
 * Lee los metadatos de un prompt de borrador. `null` si no hay o si estan rotos: un
 * prompt ilegible no se puede interpretar como nada.
 */
export function decodeDraftPrompt(raw: string | null): DraftPromptMetadata | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const candidate = parsed as Partial<DraftPromptMetadata>;
  if (candidate.kind !== 'draft') {
    return null;
  }
  if (candidate.phase !== 'confirm' && candidate.phase !== 'details') {
    return null;
  }
  const options = decodeOptions(candidate.options);
  if (options === null) {
    return null;
  }
  if (candidate.phase === 'confirm' && options.length > 0) {
    // Un resumen no ofrece opciones: solo se puede confirmar o descartar.
    return null;
  }
  return {
    kind: 'draft',
    phase: candidate.phase,
    ...(options.length > 0 ? { options } : {}),
  };
}

/**
 * Las opciones del prompt. `null` si estan rotas: una lista ilegible no se interpreta
 * como nada, y sin lista no hay ningun boton de elegir.
 */
function decodeOptions(raw: unknown): DraftOption[] | null {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const options: DraftOption[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) {
      return null;
    }
    const candidate = entry as Partial<DraftOption>;
    if (candidate.kind !== 'currency' && candidate.kind !== 'account') {
      return null;
    }
    if (typeof candidate.label !== 'string' || candidate.label.trim().length === 0) {
      return null;
    }
    if (typeof candidate.value !== 'string' || candidate.value.length === 0) {
      return null;
    }
    options.push({ kind: candidate.kind, label: candidate.label, value: candidate.value });
  }
  return options;
}
