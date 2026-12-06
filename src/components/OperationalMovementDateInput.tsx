type Props = {
  value: string
  onChange: (value: string) => void
  min?: string
  max: string
}

export function OperationalMovementDateInput({ value, onChange, min, max }: Props) {
  return (
    <label className="field">
      <span>Data da movimentação no estoque</span>
      <input type="date" value={value} min={min || undefined} max={max} onChange={(event) => onChange(event.target.value)} />
      <small className="field-helper">Informe o dia em que os itens entraram ou saíram fisicamente. A auditoria registra o horário real desta ação.</small>
    </label>
  )
}
