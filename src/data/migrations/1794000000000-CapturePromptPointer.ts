import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Unidad 1 (botones de confirmar y cancelar en los prompts de captura): el puntero al
 * prompt vigente del borrador.
 *
 * Es **aditiva**: anade una columna y no reescribe ni una fila de las que ya
 * existian.
 *
 * - `capture.promptEventId`: el evento (`capture_event`) del ultimo prompt del
 *   borrador. Es la **version** de sus botones: un boton de una version anterior no
 *   aplica sobre el borrador actual.
 *
 * El `down` quita la columna: sin ella los borradores vivos se quedan sin prompt
 * vigente y sus botones dejan de valer, pero no afecta a los movimientos ya
 * registrados.
 */
export class CapturePromptPointer1794000000000 implements MigrationInterface {
  name = 'CapturePromptPointer1794000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "capture" ADD COLUMN "promptEventId" varchar`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "capture" DROP COLUMN "promptEventId"`);
  }
}
