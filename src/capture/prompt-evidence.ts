import { EntityManager } from 'typeorm';

/**
 * La evidencia de que el prompt de un borrador **llego al chat**: su entrega ya
 * enviada, con el boton de confirmar en el teclado final.
 *
 * Solo la define el transporte (Telegram): el backend no sabe que es una entrega ni
 * que hay un chat. Por eso es **opcional**: los llamadores que no son Telegram (la
 * CLI, las pruebas) siguenPodiendo confirmar sin comprobar nada.
 *
 * La consulta va **dentro de la transaccion** del registro: recibe el gestor, para
 * que no abra otra transaccion (una transaccion anidada no se puede abrir en SQLite)
 * ni vea un estado a medias.
 *
 * `promptEventId` es el evento del prompt (la PK interna de `capture_event`): el
 * transporte lo busca con su chat y comprueba que su entrega quedo enviada.
 */
export type PromptEvidenceLoader = (
  manager: EntityManager,
  promptEventId: string,
) => Promise<boolean>;
