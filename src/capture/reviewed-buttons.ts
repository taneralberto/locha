import { sanitizeTelegramText, sanitizeTelegramTextDetailed } from '../telegram/bot-text';
import { TelegramButtonRows } from '../telegram/telegram-buttons';
import { SUMMARY_NOT_SHOWN_REPLY } from './capture-format';
import { APPLY_BUTTON } from './correction';
import { CONFIRM_BUTTON } from './draft-prompt';

/**
 * Los botones que **aplican** algo que el usuario tiene que haber revisado: el
 * registro de la operacion del resumen y la correccion del gasto.
 *
 * Los demas botones (elegir una cuenta, cambiar el importe, descartar) no aplican
 * nada por si mismos: se quedan aunque el resumen no haya llegado a verse.
 */
const APPLYING_BUTTONS: ReadonlySet<string> = new Set([CONFIRM_BUTTON, APPLY_BUTTON]);

/**
 * Quita los botones que aplican algo que el usuario **no ha visto**.
 *
 * `unreviewed` dice que el texto que sale al chat **no es** el texto que se reviso:
 * la red lo sustituyo por un aviso (el resumen no llego a verse) o no es el mismo
 * que quedo guardado. La señal la da el saneado
 * (`sanitizeTelegramTextDetailed`), no una heuristica sobre el texto.
 *
 * Descartar se conserva siempre: cancelar no registra ni aplica nada.
 */
export function withoutUnreviewedApply(
  rows: TelegramButtonRows,
  unreviewed: boolean,
): TelegramButtonRows {
  if (!unreviewed) {
    return rows;
  }
  return rows
    .map((row) => row.filter((button) => !APPLYING_BUTTONS.has(button.data)))
    .filter((row) => row.length > 0);
}

/** `true` si el teclado tiene un boton que aplica algo. */
export function hasApplyingButton(rows: TelegramButtonRows): boolean {
  return rows.some((row) => row.some((button) => APPLYING_BUTTONS.has(button.data)));
}

/**
 * `true` si un texto se puede mostrar **tal cual**: el saneado no le quita nada.
 *
 * Un nombre de cuenta con una clave o un identificador dentro se mutilaria al salir
 * (la red lo sustituye por un aviso, o el texto queda sin esa parte): el usuario
 * acabaria viendo **otra** cuenta, o ninguna. Ese texto no se ofrece con boton.
 *
 * Esto **no renombra ni oculta** la cuenta: solo decide si su nombre puede salir en
 * un selector. La cuenta sigue pudiendo elegirse por texto, y el backend sigue
 * validando el mismo nombre.
 */
export function canShowText(text: string): boolean {
  return !sanitizeTelegramTextDetailed(text).lostContent;
}

/**
 * La presentacion de una respuesta: el texto que sale al chat y el teclado que sale
 * con el.
 */
export interface PresentedReply {
  /** El texto que sale al chat. */
  text: string;
  /** El teclado que sale con el texto. */
  buttons: TelegramButtonRows;
}

/**
 * La presentacion de una respuesta que el usuario tiene que **revisar** antes de que
 * algo se aplique. Son dos caminos, y no se mezclan:
 *
 * - **Con un boton que aplica** (`cap:confirm`, `corr:aplicar`): el texto sale **tal
 *   cual** se reviso. Normalizarlo puede cambiar el nombre de una cuenta («Caja :
 *   chica» es **otra** cuenta que «Caja: chica»), asi que, si no hay nada tecnico que
 *   ocultar, el texto es el original. Si el saneado **quita** contenido (un token, el
 *   valor de una clave) o sustituye el texto entero, lo que sale ya no es lo que se
 *   reviso: no hay nada que aplicar, asi que se pide la operacion otra vez y solo
 *   queda el boton de descartar.
 * - **Sin un boton que aplica** (una consulta, un aviso): la presentacion no cambia:
 *   el texto se sanea como siempre.
 *
 * La **misma** politica se usa antes de guardar la entrega y en el envio final: lo que
 * sale al chat es lo que queda guardado, y un boton que no salio nunca se puede pulsar.
 */
export function presentReviewedReply(text: string, buttons: TelegramButtonRows): PresentedReply {
  if (!hasApplyingButton(buttons)) {
    // Solo lectura: la presentacion no cambia.
    return { text: sanitizeTelegramText(text), buttons };
  }
  // El saneado se usa aqui solo para **detectar** que hay algo tecnico que ocultar:
  // si no lo hay, el texto sale tal cual (sin normalizar).
  const inspected = sanitizeTelegramTextDetailed(text);
  if (text.trim().length === 0 || inspected.lostContent) {
    // El resumen no llego a verse como es: se pide la operacion otra vez y no sale
    // ningun boton que aplique. Descartar se conserva.
    return { text: SUMMARY_NOT_SHOWN_REPLY, buttons: withoutUnreviewedApply(buttons, true) };
  }
  return { text, buttons };
}
