import { useEffect, useRef, type ReactNode } from 'react'
import { num } from './data'
import * as echarts from 'echarts/core'
import { LineChart, BarChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { Download } from 'lucide-react'
echarts.use([LineChart, BarChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer])
const colors = ['#008a72', '#6978dc', '#df8e4a', '#5f708a']
type Series = { name: string; data: (number | null)[]; bar?: boolean }
export function Chart({
  labels,
  series,
  unit = '',
  height = 234,
}: {
  labels: string[]
  series: Series[]
  unit?: string
  height?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const available = series.some((s) => s.data.some(Number.isFinite))
  function exportChart() {
    const chart = echarts.getInstanceByDom(ref.current!)
    if (!chart) return
    const link = document.createElement('a')
    link.href = chart.getDataURL({ type: 'png', backgroundColor: '#fff', pixelRatio: 2 })
    link.download =
      'inferbench-' + series[0].name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.png'
    link.click()
  }
  useEffect(() => {
    const el = ref.current!
    const c = echarts.init(el)
    const watch = new ResizeObserver(() => c.resize())
    watch.observe(el)
    return () => {
      watch.disconnect()
      c.dispose()
    }
  }, [])
  useEffect(() => {
    const c = echarts.getInstanceByDom(ref.current!)
    const axis = { color: '#748196', fontSize: 11, fontFamily: 'Segoe UI, sans-serif' }
    c?.setOption(
      {
        animation: false,
        color: colors,
        grid: { left: 5, right: 14, bottom: 6, top: 44, containLabel: true },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          valueFormatter: (v: number) => num(v, 2) + ' ' + unit,
        },
        legend: {
          left: 0,
          right: 30,
          type: 'scroll',
          top: 0,
          itemWidth: 10,
          itemHeight: 8,
          icon: 'roundRect',
          textStyle: { ...axis, fontSize: 12, color: '#445167' },
        },
        xAxis: {
          type: 'category',
          data: labels,
          boundaryGap: labels.length === 1 || series.some((s) => s.bar),
          axisLabel: { ...axis, hideOverlap: true, margin: 12 },
          axisTick: { show: false },
          axisLine: { lineStyle: { color: '#e4e9ed' } },
        },
        yAxis: {
          type: 'value',
          axisLabel: { ...axis, formatter: (v: number) => num(v, 3) },
          splitLine: { lineStyle: { type: 'dashed', color: '#e4e9ed' } },
        },
        series: series.map((s, i) => ({
          type: s.bar ? 'bar' : 'line',
          name: s.name,
          data: s.data,
          barMaxWidth: 30,
          smooth: 0.23,
          showSymbol: labels.length < 35,
          symbol: 'circle',
          symbolSize: 7,
          itemStyle: s.bar
            ? { borderRadius: [4, 4, 0, 0] }
            : { borderWidth: 1.5, borderColor: '#fff' },
          lineStyle: { width: 2.6 },
          areaStyle:
            i || s.bar
              ? undefined
              : {
                  color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: '#13ae882f' },
                    { offset: 1, color: '#13ae8803' },
                  ]),
                },
        })),
      },
      true,
    )
  }, [series, labels, unit])
  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {available ? (
        <button
          className="chart-save link"
          aria-label={'Download ' + series[0].name + ' chart as PNG'}
          title="Download chart as PNG"
          onClick={exportChart}
        >
          <Download size={15} />
        </button>
      ) : (
        <div className="empty">No reported values</div>
      )}
    </div>
  )
}
export function Panel({
  title,
  subtitle,
  action,
  children,
}: {
  title: string
  subtitle?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="card pad">
      <div className="heading">
        <div>
          <h3>{title}</h3>
          {subtitle && <small>{subtitle}</small>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}
export function Table({ heads, rows }: { heads: string[]; rows: ReactNode[][] }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {heads.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <p>No results yet.</p>}
    </div>
  )
}
export function Metrics({ items }: { items: [string, string, string, ReactNode][] }) {
  return (
    <div className="metrics">
      {items.map(([title, value, hint, icon]) => (
        <div className="card metric" key={title}>
          <div>
            {title}
            <i>{icon}</i>
          </div>
          <strong>{value}</strong>
          <small>{hint}</small>
        </div>
      ))}
    </div>
  )
}
