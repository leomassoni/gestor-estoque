import { useId } from 'react'
import { formatPreparationDuration, parsePreparationDurationInput } from '../domain/preparationDuration'

type Props = { value: string; onChange: (value: string) => void; required?: boolean; legacyUnconverted?: boolean }

export function PreparationDurationInput({ value, onChange, required = false, legacyUnconverted = false }: Props) {
  const helpId = useId()
  const parsed = parsePreparationDurationInput(value)
  return (
    <label className="field">
      <span>Tempo de preparo{required ? ' *' : ''}</span>
      <input
        type="text"
        inputMode="text"
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Ex.: 24h 30min ou 15s"
        aria-invalid={!parsed.ok && !legacyUnconverted}
        aria-describedby={helpId}
      />
      <span id={helpId} className="helper-text">
        Use horas, minutos e/ou segundos. Vazio usa 24h somente no cálculo do mínimo sugerido.
      </span>
      {!legacyUnconverted && parsed.ok && parsed.seconds !== null ? (
        <span className="helper-text">Duração interpretada: {formatPreparationDuration(parsed.seconds)}</span>
      ) : null}
      {legacyUnconverted && value.trim() ? <span className="helper-text">Valor legado preservado sem conversão. O cálculo atual considera 24h; altere o texto para um prazo explícito, como 2h, para atualizá-lo.</span> : null}
      {!parsed.ok && !legacyUnconverted ? <span className="helper-text" role="alert">{parsed.error}</span> : null}
    </label>
  )
}
