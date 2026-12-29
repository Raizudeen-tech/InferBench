import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as echarts from 'echarts/core'
import { LineChart, BarChart, HeatmapChart as EHeatmapChart, CustomChart } from 'echarts/charts'
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  VisualMapComponent,
  MarkLineComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { ChevronLeft, ChevronRight, Download } from 'lucide-react'
import { num, type Row } from './data'
import { InfoTip } from './controls'
import { useTheme, type ResolvedTheme } from './theme'

echarts.use([
  LineChart,
  BarChart,
  EHeatmapChart,
  CustomChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  VisualMapComponent,
  MarkLineComponent,
  CanvasRenderer,
])

const CHART_FONT =
  "'DM Sans', 'Segoe UI Variable Text', 'Segoe UI Variable', 'Segoe UI', system-ui, -apple-system, sans-serif"

export function chartPalette(theme: ResolvedTheme) {
  const dark = theme === 'dark'
  return {
    bg: dark ? '#101010' : '#ffffff',
    ink: dark ? '#f5f5f5' : '#111111',
    axis: dark ? '#999999' : '#595959',
    legend: dark ? '#d4d4d4' : '#333333',
    split: dark ? '#222222' : '#e6e6e6',
    border: dark ? '#333333' : '#d4d4d4',
    tooltipBg: dark ? '#1a1a1a' : '#ffffff',
    signal: dark ? '#b59aff' : '#7850dc',
    secondary: dark ? '#70dca4' : '#209b69',
    amber: dark ? '#ffc079' : '#ed8e31',
    red: dark ? '#f05272' : '#b81f42',
    slate: dark ? '#a8a8a8' : '#595959',
    wait: dark ? '#eeeeee' : '#43404f',
    series: dark
      ? ['#b59aff', '#70dca4', '#ffc079', '#d4d4d4', '#f05272', '#8c8c8c']
      : ['#7850dc', '#209b69', '#ed8e31', '#333333', '#b81f42', '#737373'],
    heat: dark
      ? ['#19171e', '#35284b', '#604492', '#9168db', '#c8adff']
      : ['#f7f4ff', '#e6dbfc', '#bb9bf8', '#9667e7', '#5029a0'],
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const ch = [r, g, b].map((n) => {
    const v = n / 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

function heatCellInk(stops: string[], ratio: number): string {
  const t = Math.max(0, Math.min(1, ratio))
  const scaled = t * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(scaled))
  const frac = scaled - i
  const a = hexToRgb(stops[i])
  const b = hexToRgb(stops[i + 1])
  const rgb: [number, number, number] = [
    a[0] + (b[0] - a[0]) * frac,
    a[1] + (b[1] - a[1]) * frac,
    a[2] + (b[2] - a[2]) * frac,
  ]
  const bg = relativeLuminance(rgb)
  const light = relativeLuminance([245, 245, 245])
  const dark = relativeLuminance([13, 13, 13])
  return (light + 0.05) / (bg + 0.05) >= (bg + 0.05) / (dark + 0.05) ? '#f5f5f5' : '#0d0d0d'
}

function downloadPng(dom: HTMLDivElement | null, title: string, theme: ResolvedTheme) {
  if (!dom) return
  const chart = echarts.getInstanceByDom(dom)
  if (!chart) return
  const link = document.createElement('a')
  link.href = chart.getDataURL({
    type: 'png',
    backgroundColor: chartPalette(theme).bg,
    pixelRatio: 2,
  })
  link.download = 'inferbench-' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.png'
  link.click()
}

export type Series = {
  name: string
  data: (number | null)[]
  bar?: boolean
  area?: boolean
  stack?: string
  dashed?: boolean
  color?: string
  yAxisIndex?: number
}

export function Chart({
  labels,
  series,
  unit = '',
  height = 240,
  zoom = false,
  connectGroup,
  markLines,
  yAxisNames,
}: {
  labels: string[]
  series: Series[]
  unit?: string
  height?: number
  zoom?: boolean
  connectGroup?: string
  markLines?: { label: string; value: number; color?: string }[]
  yAxisNames?: [string, string]
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const available = series.some((s) => s.data.some((v) => Number.isFinite(v)))
  const showZoom = zoom || labels.length >= 28

  useEffect(() => {
    const el = ref.current!
    const c = echarts.init(el)
    if (connectGroup) {
      c.group = connectGroup
      echarts.connect(connectGroup)
    }
    const watch = new ResizeObserver(() => c.resize())
    watch.observe(el)
    return () => {
      watch.disconnect()
      c.dispose()
    }
  }, [connectGroup])

  useEffect(() => {
    const c = echarts.getInstanceByDom(ref.current!)
    if (!c) return
    const pal = chartPalette(resolved)
    const axisLabel = { color: pal.axis, fontSize: 11, fontFamily: CHART_FONT }
    const hasDual = !!yAxisNames
    const isStackedBar = series.some((s) => s.bar && s.stack)
    c.setOption(
      {
        animation: false,
        color: pal.series,
        grid: {
          left: 8,
          right: hasDual ? 14 : 16,
          bottom: showZoom ? 32 : 8,
          top: 38,
          containLabel: true,
        },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          axisPointer: {
            type: series.some((s) => s.bar) ? 'shadow' : 'line',
            lineStyle: { color: pal.border, width: 1 },
          },
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          valueFormatter: (v: unknown) =>
            typeof v === 'number' && Number.isFinite(v)
              ? num(v, 2) + (unit ? ' ' + unit : '')
              : '—',
        },
        legend: {
          left: 0,
          right: 28,
          type: 'scroll',
          top: 0,
          itemWidth: 10,
          itemHeight: 4,
          icon: 'rect',
          selectedMode: true,
          pageIconColor: pal.legend,
          pageIconInactiveColor: pal.border,
          pageTextStyle: { color: pal.axis },
          textStyle: { color: pal.legend, fontSize: 11.5, fontFamily: CHART_FONT },
        },
        dataZoom: showZoom
          ? [
              { type: 'inside', xAxisIndex: 0 },
              {
                type: 'slider',
                xAxisIndex: 0,
                height: 14,
                bottom: 4,
                borderColor: pal.split,
                backgroundColor: resolved === 'dark' ? '#141414' : '#f5f5f5',
                dataBackground: {
                  lineStyle: { color: pal.border },
                  areaStyle: {
                    color: resolved === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)',
                  },
                },
                selectedDataBackground: {
                  lineStyle: { color: pal.signal },
                  areaStyle: {
                    color: resolved === 'dark' ? 'rgba(181,154,255,0.18)' : 'rgba(120,80,220,0.12)',
                  },
                },
                fillerColor:
                  resolved === 'dark' ? 'rgba(181,154,255,0.16)' : 'rgba(120,80,220,0.10)',
                handleStyle: { color: pal.signal, borderColor: pal.signal },
                moveHandleStyle: { color: pal.axis },
                emphasis: {
                  handleStyle: { color: pal.signal, borderColor: pal.ink },
                  moveHandleStyle: { color: pal.ink },
                },
                textStyle: { color: pal.axis, fontSize: 10, fontFamily: CHART_FONT },
              },
            ]
          : undefined,
        xAxis: {
          type: 'category',
          data: labels,
          boundaryGap: labels.length === 1 || series.some((s) => s.bar),
          axisLabel: { ...axisLabel, hideOverlap: true, margin: 10 },
          axisTick: { show: false },
          axisLine: { lineStyle: { color: pal.split } },
        },
        yAxis: hasDual
          ? [
              {
                type: 'value',
                name: yAxisNames[0],
                nameTextStyle: { color: pal.axis, fontSize: 10, fontFamily: CHART_FONT },
                axisLabel: { ...axisLabel, formatter: (v: number) => num(v, 2) },
                splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
              },
              {
                type: 'value',
                name: yAxisNames[1],
                nameTextStyle: { color: pal.axis, fontSize: 10, fontFamily: CHART_FONT },
                axisLabel: { ...axisLabel, formatter: (v: number) => num(v, 2) },
                splitLine: { show: false },
              },
            ]
          : {
              type: 'value',
              axisLabel: { ...axisLabel, formatter: (v: number) => num(v, 3) },
              splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
            },
        series: series.map((s, i) => {
          const baseColor = s.color || pal.series[i % pal.series.length]
          const useArea = s.area ?? (!s.bar && i === 0 && !series.some((x) => x.stack))
          const isTopMark = i === 0 && markLines?.length
          return {
            type: s.bar ? 'bar' : 'line',
            name: s.name,
            data: s.data,
            stack: s.stack,
            yAxisIndex: hasDual ? (s.yAxisIndex ?? 0) : 0,
            barMaxWidth: isStackedBar ? 34 : 26,
            smooth: s.bar ? undefined : 0.12,
            showSymbol: !s.bar && labels.length < 28,
            symbol: 'circle',
            symbolSize: 5,
            itemStyle: s.bar
              ? {
                  color: baseColor,
                  borderRadius: s.stack ? [0, 0, 0, 0] : [2, 2, 0, 0],
                }
              : { color: baseColor, borderWidth: 1.5, borderColor: pal.bg },
            lineStyle: {
              width: s.dashed ? 1.5 : 2,
              color: baseColor,
              type: s.dashed ? 'dashed' : 'solid',
            },
            areaStyle: useArea
              ? {
                  color: s.stack
                    ? baseColor + (resolved === 'dark' ? '40' : '28')
                    : new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                        { offset: 0, color: baseColor + (resolved === 'dark' ? '58' : '42') },
                        { offset: 1, color: baseColor + '00' },
                      ]),
                }
              : undefined,
            markLine: isTopMark
              ? {
                  symbol: 'none',
                  silent: true,
                  label: {
                    color: pal.axis,
                    fontSize: 10,
                    formatter: '{b}',
                    fontFamily: CHART_FONT,
                  },
                  lineStyle: { type: 'dashed', width: 1.25 },
                  data: markLines.map((m) => ({
                    name: m.label,
                    yAxis: m.value,
                    lineStyle: { color: m.color || pal.amber },
                  })),
                }
              : undefined,
          }
        }),
      },
      true,
    )
  }, [series, labels, unit, resolved, showZoom, markLines, yAxisNames])

  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {available ? (
        <button
          type="button"
          className="chart-save link"
          aria-label={'Download ' + (series[0]?.name || 'chart') + ' chart as PNG'}
          title="Download PNG"
          onClick={() => downloadPng(ref.current, series[0]?.name || 'chart', resolved)}
        >
          <Download size={13} />
        </button>
      ) : (
        <div className="empty">No reported values</div>
      )}
    </div>
  )
}

export function HistogramChart({
  values,
  unit = 'ms',
  height = 240,
  p50,
  p95,
  name = 'Requests',
}: {
  values: number[]
  unit?: string
  height?: number
  p50?: number | null
  p95?: number | null
  name?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const clean = values.filter((v) => Number.isFinite(v))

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
    if (!c) return
    if (!clean.length) {
      c.clear()
      return
    }
    const pal = chartPalette(resolved)
    const min = Math.min(...clean)
    const max = Math.max(...clean)
    const binCount =
      min === max ? 1 : Math.min(20, Math.max(5, Math.ceil(Math.sqrt(clean.length) * 1.4)))
    const width = min === max ? 1 : (max - min) / binCount
    const counts = new Array<number>(binCount).fill(0)
    for (const v of clean) {
      const idx = min === max ? 0 : Math.min(binCount - 1, Math.floor((v - min) / width))
      counts[idx]++
    }
    const labels = counts.map((_, i) => {
      if (min === max) return num(min, 1)
      const a = min + i * width
      const b = a + width
      const precision = width < 1 ? 2 : width < 10 ? 1 : 0
      return num(a, precision) + '\u2013' + num(b, precision)
    })
    const markData: {
      name: string
      xAxis: number
      lineStyle: { color: string }
      label?: { position: string; distance: number }
    }[] = []
    const toBin = (val?: number | null) =>
      val != null && Number.isFinite(val)
        ? min === max
          ? 0
          : Math.min(binCount - 1, Math.max(0, Math.floor((val - min) / width)))
        : null
    const p50Bin = toBin(p50)
    const p95Bin = toBin(p95)
    if (p50Bin != null)
      markData.push({
        name: 'P50',
        xAxis: p50Bin,
        lineStyle: { color: pal.secondary },
        label: { position: 'end', distance: 4 },
      })
    if (p95Bin != null)
      markData.push({
        name: 'P95',
        xAxis: p95Bin,
        lineStyle: { color: pal.amber },
        label: {
          position: p95Bin === p50Bin ? 'insideEndTop' : 'end',
          distance: p95Bin === p50Bin ? 16 : 4,
        },
      })

    c.setOption(
      {
        animation: false,
        grid: { left: 8, right: 16, bottom: 24, top: 32, containLabel: true },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          axisPointer: { type: 'shadow' },
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          formatter: (params: unknown) => {
            const p = (params as { dataIndex: number; value: number }[])[0]
            if (!p) return ''
            if (min === max) return `${num(min, 2)} ${unit}: ${p.value} requests`
            const a = min + p.dataIndex * width
            const b = a + width
            return `${num(a, 1)}–${num(b, 1)} ${unit}\n${p.value} requests`
          },
        },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: pal.axis, fontSize: 11, hideOverlap: true, fontFamily: CHART_FONT },
          axisTick: { show: false },
          axisLine: { lineStyle: { color: pal.split } },
          name: unit,
          nameLocation: 'middle',
          nameGap: 24,
          nameTextStyle: { color: pal.axis, fontSize: 10, fontFamily: CHART_FONT },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          axisLabel: { color: pal.axis, fontSize: 11, fontFamily: CHART_FONT },
          splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
        },
        series: [
          {
            type: 'bar',
            name,
            data: counts,
            barWidth: '80%',
            itemStyle: {
              color: resolved === 'dark' ? '#e797b7' : '#ce648e',
              borderRadius: [6, 6, 0, 0],
            },
            markLine: markData.length
              ? {
                  symbol: 'none',
                  silent: true,
                  lineStyle: { type: 'dashed', width: 1.5 },
                  label: { color: pal.ink, fontSize: 10, formatter: '{b}', fontFamily: CHART_FONT },
                  data: markData,
                }
              : undefined,
          },
        ],
      },
      true,
    )
  }, [values, unit, p50, p95, name, resolved])

  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {clean.length ? (
        <button
          type="button"
          className="chart-save link"
          aria-label="Download histogram PNG"
          title="Download PNG"
          onClick={() => downloadPng(ref.current, name + '-distribution', resolved)}
        >
          <Download size={13} />
        </button>
      ) : (
        <div className="empty">No distribution samples</div>
      )}
    </div>
  )
}

export function HeatmapChart({
  xLabels,
  yLabels,
  data,
  unit = '',
  height = 240,
  title = 'Context heatmap',
}: {
  xLabels: string[]
  yLabels: string[]
  data: [number, number, number | null][]
  unit?: string
  height?: number
  title?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const numeric = data.map((d) => d[2]).filter((v): v is number => v != null && Number.isFinite(v))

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
    if (!c) return
    if (!numeric.length) {
      c.clear()
      return
    }
    const pal = chartPalette(resolved)
    const min = Math.min(...numeric)
    const max = Math.max(...numeric)
    c.setOption(
      {
        animation: false,
        grid: { left: 10, right: 20, top: 14, bottom: 44, containLabel: true },
        tooltip: {
          position: 'top',
          renderMode: 'richText',
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          formatter: (p: unknown) => {
            const item = (p as { value: [number, number, number | string] }).value
            const val =
              typeof item[2] === 'number' ? num(item[2], 2) + (unit ? ' ' + unit : '') : '—'
            return `${yLabels[item[1]] ?? ''} · ${xLabels[item[0]] ?? ''}\n${val}`
          },
        },
        xAxis: {
          type: 'category',
          data: xLabels,
          axisLabel: { color: pal.axis, fontSize: 11, fontFamily: CHART_FONT },
          splitArea: { show: false },
          axisLine: { lineStyle: { color: pal.split } },
        },
        yAxis: {
          type: 'category',
          data: yLabels,
          axisLabel: { color: pal.axis, fontSize: 11, fontFamily: CHART_FONT },
          axisLine: { lineStyle: { color: pal.split } },
        },
        visualMap: {
          min,
          max: max === min ? min + 1 : max,
          calculable: false,
          orient: 'horizontal',
          left: 'center',
          bottom: 2,
          itemWidth: 10,
          itemHeight: 120,
          textStyle: { color: pal.axis, fontSize: 10, fontFamily: CHART_FONT },
          inRange: { color: pal.heat },
        },
        series: [
          {
            type: 'heatmap',
            name: title,
            data: data.map(([x, y, v]) => {
              const ratio =
                v == null || !Number.isFinite(v)
                  ? null
                  : max === min
                    ? 0.5
                    : (v - min) / (max - min)
              return {
                value: [x, y, v ?? '-'],
                label: {
                  color: ratio == null ? pal.axis : heatCellInk(pal.heat, ratio),
                },
              }
            }),
            label: {
              show: xLabels.length * yLabels.length <= 42,
              fontSize: 11,
              fontFamily: CHART_FONT,
              formatter: (p: unknown) => {
                const v = (p as { value: [number, number, number | string] }).value[2]
                return typeof v === 'number' ? num(v, v < 10 ? 1 : 0) : '—'
              },
            },
            itemStyle: {
              borderRadius: 2,
              borderColor: pal.bg,
              borderWidth: 2,
            },
          },
        ],
      },
      true,
    )
  }, [xLabels, yLabels, data, unit, title, resolved])

  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {numeric.length ? (
        <button
          type="button"
          className="chart-save link"
          aria-label={'Download ' + title + ' PNG'}
          title="Download PNG"
          onClick={() => downloadPng(ref.current, title, resolved)}
        >
          <Download size={13} />
        </button>
      ) : (
        <div className="empty">Not enough matrix data</div>
      )}
    </div>
  )
}

export function ComparisonBarChart({
  labels,
  baseline,
  candidate,
  unit = '',
  height = 240,
  showDeltas = true,
  title = 'Comparison',
}: {
  labels: string[]
  baseline: (number | null)[]
  candidate: (number | null)[]
  unit?: string
  height?: number
  showDeltas?: boolean
  title?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const available = [...baseline, ...candidate].some((v) => Number.isFinite(v))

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
    if (!c) return
    const pal = chartPalette(resolved)
    c.setOption(
      {
        animation: false,
        grid: { left: 8, right: 16, bottom: 8, top: 40, containLabel: true },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          axisPointer: { type: 'shadow' },
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          formatter: (params: unknown) => {
            const list = params as { dataIndex: number; seriesName: string; value: number | null }[]
            if (!list.length) return ''
            const i = list[0].dataIndex
            const a = baseline[i]
            const b = candidate[i]
            const delta =
              showDeltas && a && b != null && Number.isFinite(a) && Number.isFinite(b)
                ? ` (${b >= a ? '+' : ''}${num((100 * (b - a)) / a, 1)}%)`
                : ''
            return [
              labels[i],
              `Baseline: ${num(a, 2)}${unit ? ' ' + unit : ''}`,
              `Candidate: ${num(b, 2)}${unit ? ' ' + unit : ''}${delta}`,
            ].join('\n')
          },
        },
        legend: {
          left: 0,
          top: 0,
          itemWidth: 10,
          itemHeight: 4,
          icon: 'rect',
          textStyle: { color: pal.legend, fontSize: 11.5, fontFamily: CHART_FONT },
        },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: pal.axis, fontSize: 11, hideOverlap: true, fontFamily: CHART_FONT },
          axisTick: { show: false },
          axisLine: { lineStyle: { color: pal.split } },
        },
        yAxis: {
          type: 'value',
          axisLabel: {
            color: pal.axis,
            fontSize: 11,
            formatter: (v: number) => num(v, 2),
            fontFamily: CHART_FONT,
          },
          splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
        },
        series: [
          {
            name: 'Baseline',
            type: 'bar',
            barMaxWidth: 28,
            data: baseline,
            itemStyle: { color: pal.secondary, borderRadius: [2, 2, 0, 0] },
          },
          {
            name: 'Candidate',
            type: 'bar',
            barMaxWidth: 28,
            data: candidate,
            itemStyle: {
              color: resolved === 'dark' ? '#e797b7' : '#ce648e',
              borderRadius: [6, 6, 0, 0],
            },
            label: showDeltas
              ? {
                  show: true,
                  position: 'top',
                  fontSize: 10,
                  fontWeight: 600,
                  fontFamily: CHART_FONT,
                  color: pal.axis,
                  formatter: (p: unknown) => {
                    const idx = (p as { dataIndex: number }).dataIndex
                    const a = baseline[idx]
                    const b = candidate[idx]
                    if (!a || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return ''
                    const pct = (100 * (b - a)) / a
                    return (pct >= 0 ? '+' : '') + num(pct, 0) + '%'
                  },
                }
              : undefined,
          },
        ],
      },
      true,
    )
  }, [labels, baseline, candidate, unit, showDeltas, resolved])

  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {available ? (
        <button
          type="button"
          className="chart-save link"
          aria-label={'Download ' + title + ' PNG'}
          title="Download PNG"
          onClick={() => downloadPng(ref.current, title, resolved)}
        >
          <Download size={13} />
        </button>
      ) : (
        <div className="empty">No comparable values</div>
      )}
    </div>
  )
}

export function TimingBreakdownChart({
  segments,
  height = 112,
}: {
  segments: { name: string; value: number | null; color?: string }[]
  height?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const active = segments.filter((s) => s.value != null && Number.isFinite(s.value) && s.value > 0)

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
    if (!c) return
    if (!active.length) {
      c.clear()
      return
    }
    const pal = chartPalette(resolved)
    const defaultColors = [pal.wait, pal.amber, pal.signal, pal.secondary]
    const total = active.reduce((n, s) => n + (s.value ?? 0), 0)
    c.setOption(
      {
        animation: false,
        grid: { left: 6, right: 16, top: 30, bottom: 18, containLabel: true },
        tooltip: {
          trigger: 'item',
          renderMode: 'richText',
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          formatter: (p: unknown) => {
            const x = p as { seriesName: string; value: number }
            const share = total > 0 ? (100 * x.value) / total : 0
            return `${x.seriesName}: ${num(x.value, 1)} ms (${num(share, 1)}%)`
          },
        },
        legend: {
          left: 0,
          top: 0,
          itemWidth: 10,
          itemHeight: 4,
          icon: 'rect',
          textStyle: { color: pal.legend, fontSize: 11.5, fontFamily: CHART_FONT },
        },
        xAxis: {
          type: 'value',
          max: total,
          axisLabel: {
            color: pal.axis,
            fontSize: 10.5,
            fontFamily: CHART_FONT,
            formatter: (v: number) => (total >= 5000 ? num(v / 1000, 1) + ' s' : num(v, 0) + ' ms'),
          },
          splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
        },
        yAxis: {
          type: 'category',
          data: ['Request'],
          show: false,
        },
        series: active.map((s, i) => ({
          name: s.name,
          type: 'bar',
          stack: 'total',
          barWidth: 26,
          data: [s.value],
          itemStyle: {
            color: s.color || defaultColors[i % defaultColors.length],
            borderRadius:
              i === 0 && active.length === 1
                ? [3, 3, 3, 3]
                : i === 0
                  ? [3, 0, 0, 3]
                  : i === active.length - 1
                    ? [0, 3, 3, 0]
                    : [0, 0, 0, 0],
          },
        })),
      },
      true,
    )
  }, [segments, resolved])

  return (
    <div className="chart" style={{ height }}>
      <div ref={ref} style={{ height: '100%' }} />
      {!active.length && <div className="empty">No phase timings available</div>}
    </div>
  )
}

const MAX_WATERFALL_ROWS = 12
const WATERFALL_SAVE_RESERVE = 36
const WATERFALL_LEGEND_TOP = 4
const WATERFALL_LEGEND_LINE_HEIGHT = 14

type WaterfallSpan = {
  index: number
  start: number
  end: number
  label: string
  dur: number
  relStart: number
  relEnd: number
}

type PreparedRow = {
  row: Row
  label: string
  absStart: number
  absEnd: number
  duration: number
  ttfbEnd: number | null
  ttftEnd: number | null
  lastEnd: number | null
}

function fmtOffset(msVal: number, useSeconds: boolean) {
  return useSeconds ? num(msVal / 1000, 2) + 's' : num(msVal, msVal < 10 ? 1 : 0) + ' ms'
}

export function RequestWaterfallChart({
  rows,
  title = 'request-timeline',
  action,
}: {
  action?: ReactNode
  rows: Row[]
  title?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { resolved } = useTheme()
  const [aligned, setAligned] = useState(false)
  const [selection, selectRow] = useState<number | null>(null)
  const [chartWidth, setChartWidth] = useState(0)
  const [viewMode, setViewMode] = useState<'window' | 'slowest' | 'sampled'>('window')
  const [phaseScope, setPhaseScope] = useState<'measure' | 'all'>('measure')
  const [page, setPage] = useState(0)

  const hasNonMeasure = useMemo(
    () => rows.some((r) => r.phase !== 'measure' && r.phase !== 'drop'),
    [rows],
  )
  const effectiveScope = hasNonMeasure ? phaseScope : 'all'

  const { timed, missingCount, droppedCount } = useMemo(() => {
    let missing = 0
    let dropped = 0
    const list: PreparedRow[] = []
    for (const r of rows) {
      if (effectiveScope === 'measure' && r.phase !== 'measure') {
        if (r.phase === 'drop') dropped++
        continue
      }
      if (r.phase === 'drop') {
        dropped++
        continue
      }
      const off = Number.isFinite(r.clockOffset) ? r.clockOffset : 0
      const start = Number.isFinite(r.start_ms) ? r.start_ms + off : NaN
      const end = Number.isFinite(r.end_ms) ? r.end_ms + off : NaN
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        missing++
        continue
      }
      const dur = end - start
      const clamp = (v: number) => Math.min(end, Math.max(start, v))
      const ttfbEnd =
        Number.isFinite(r.ttfb) && r.ttfb >= 0
          ? clamp(start + r.ttfb)
          : Number.isFinite(r.first_byte_ms)
            ? clamp(r.first_byte_ms + off)
            : null
      const ttftEnd =
        Number.isFinite(r.ttft) && r.ttft >= 0
          ? clamp(start + r.ttft)
          : Number.isFinite(r.first_ms)
            ? clamp(r.first_ms + off)
            : null
      const lastEnd =
        Number.isFinite(r.last_ms) && r.last_ms >= r.start_ms ? clamp(r.last_ms + off) : null
      const label =
        '#' +
        r.group +
        '.' +
        r.index +
        (r.turn > 1 ? '.' + r.turn : '') +
        (r.trial > 1 ? ' t' + r.trial : '') +
        (r.phase !== 'measure' ? ' · ' + r.phase[0] : '')
      list.push({
        row: r,
        label,
        absStart: start,
        absEnd: end,
        duration: dur,
        ttfbEnd,
        ttftEnd,
        lastEnd,
      })
    }
    list.sort(
      (a, b) => a.absStart - b.absStart || a.row.group - b.row.group || a.row.index - b.row.index,
    )
    return { timed: list, missingCount: missing, droppedCount: dropped }
  }, [rows, effectiveScope])

  const pageCount = Math.max(1, Math.ceil(timed.length / MAX_WATERFALL_ROWS))
  const safePage = Math.min(page, pageCount - 1)

  const displayed = useMemo(() => {
    if (timed.length <= MAX_WATERFALL_ROWS) return timed
    if (viewMode === 'slowest') {
      return [...timed]
        .sort((a, b) => b.duration - a.duration || a.absStart - b.absStart)
        .slice(0, MAX_WATERFALL_ROWS)
        .sort((a, b) => a.absStart - b.absStart)
    }
    if (viewMode === 'sampled') {
      const out: PreparedRow[] = []
      const step = (timed.length - 1) / (MAX_WATERFALL_ROWS - 1)
      for (let i = 0; i < MAX_WATERFALL_ROWS; i++) out.push(timed[Math.round(i * step)])
      return out
    }
    return timed.slice(safePage * MAX_WATERFALL_ROWS, (safePage + 1) * MAX_WATERFALL_ROWS)
  }, [timed, viewMode, safePage])

  const chartData = useMemo(() => {
    if (!displayed.length) {
      return {
        origin: 0,
        spanMax: 0,
        labels: [] as string[],
        wait: [] as WaterfallSpan[],
        gap: [] as WaterfallSpan[],
        gen: [] as WaterfallSpan[],
        tail: [] as WaterfallSpan[],
        plain: [] as WaterfallSpan[],
        failed: [] as WaterfallSpan[],
      }
    }
    const origin = Math.min(...displayed.map((d) => d.absStart))
    const spanMax = Math.max(...displayed.map((d) => (aligned ? d.duration : d.absEnd - origin)), 1)
    // Reverse for top-to-bottom chronological order on ECharts category Y axis.
    const rev = [...displayed].reverse()
    const wait: WaterfallSpan[] = []
    const gap: WaterfallSpan[] = []
    const gen: WaterfallSpan[] = []
    const tail: WaterfallSpan[] = []
    const plain: WaterfallSpan[] = []
    const failed: WaterfallSpan[] = []

    const push = (
      arr: WaterfallSpan[],
      index: number,
      sAbs: number,
      eAbs: number,
      label: string,
      relStart: number,
      relEnd: number,
    ) => {
      const start = sAbs - origin - (aligned ? relStart : 0)
      const end = eAbs - origin - (aligned ? relStart : 0)
      if (end < start) return
      arr.push({ index, start, end, label, dur: end - start, relStart, relEnd })
    }

    rev.forEach((d, idx) => {
      const relStart = d.absStart - origin
      const relEnd = d.absEnd - origin
      if (d.row.status !== 'ok') {
        push(failed, idx, d.absStart, d.absEnd, d.label, relStart, relEnd)
        return
      }
      const hasTtfb = d.ttfbEnd != null
      const hasTtft = d.ttftEnd != null
      if (!hasTtfb && !hasTtft) {
        push(plain, idx, d.absStart, d.absEnd, d.label, relStart, relEnd)
        return
      }
      if (hasTtfb && hasTtft) {
        push(wait, idx, d.absStart, d.ttfbEnd!, d.label, relStart, relEnd)
        const gapEnd = Math.max(d.ttfbEnd!, d.ttftEnd!)
        if (gapEnd > d.ttfbEnd!) push(gap, idx, d.ttfbEnd!, gapEnd, d.label, relStart, relEnd)
        const genStart = gapEnd
        const genEnd = d.lastEnd != null && d.lastEnd >= genStart ? d.lastEnd : d.absEnd
        if (genEnd > genStart || genEnd === d.absEnd)
          push(
            d.lastEnd == null || d.lastEnd < genStart ? plain : gen,
            idx,
            genStart,
            genEnd,
            d.label,
            relStart,
            relEnd,
          )
        if (d.lastEnd != null && d.lastEnd >= genStart && d.absEnd > d.lastEnd)
          push(tail, idx, d.lastEnd, d.absEnd, d.label, relStart, relEnd)
      } else if (hasTtft) {
        push(wait, idx, d.absStart, d.ttftEnd!, d.label, relStart, relEnd)
        const genEnd = d.lastEnd != null && d.lastEnd >= d.ttftEnd! ? d.lastEnd : d.absEnd
        if (genEnd > d.ttftEnd!)
          push(
            d.lastEnd == null || d.lastEnd < d.ttftEnd! ? plain : gen,
            idx,
            d.ttftEnd!,
            genEnd,
            d.label,
            relStart,
            relEnd,
          )
        if (d.lastEnd != null && d.lastEnd >= d.ttftEnd! && d.absEnd > d.lastEnd)
          push(tail, idx, d.lastEnd, d.absEnd, d.label, relStart, relEnd)
      } else {
        // First byte present, no visible first token recorded.
        push(wait, idx, d.absStart, d.ttfbEnd!, d.label, relStart, relEnd)
        if (d.absEnd > d.ttfbEnd!) push(plain, idx, d.ttfbEnd!, d.absEnd, d.label, relStart, relEnd)
      }
    })

    return {
      origin,
      spanMax,
      labels: rev.map((d) => d.label),
      wait,
      gap,
      gen,
      tail,
      plain,
      failed,
    }
  }, [displayed, aligned])

  const seriesNames = useMemo(() => {
    const names: string[] = []
    if (chartData.wait.length) names.push('Initial wait')
    if (chartData.gap.length) names.push('Byte to text')
    if (chartData.gen.length) names.push('Generation')
    if (chartData.tail.length) names.push('Stream tail')
    if (chartData.plain.length) names.push('Unclassified')
    if (chartData.failed.length) names.push('Failed / cancelled')
    return names
  }, [chartData])

  const compact = chartWidth > 0 && chartWidth < 460
  const legendFontSize = compact ? 11 : 12
  const legendItemGap = compact ? 8 : 18
  const legendWidth =
    chartWidth > 0 ? Math.max(120, chartWidth - WATERFALL_SAVE_RESERVE) : undefined
  const legendRows = useMemo(() => {
    if (!seriesNames.length || !legendWidth) return 1
    let rows = 1
    let x = 0
    const charW = compact ? 6.2 : 6.6
    for (const name of seriesNames) {
      const itemW = 10 + 5 + Math.ceil(name.length * charW)
      if (x > 0 && x + itemW > legendWidth) {
        rows++
        x = itemW + legendItemGap
      } else {
        x += itemW + legendItemGap
      }
    }
    return rows
  }, [seriesNames, legendWidth, legendItemGap, compact])
  const legendHeight =
    legendRows * WATERFALL_LEGEND_LINE_HEIGHT + Math.max(0, legendRows - 1) * legendItemGap
  const gridTop = Math.max(34, WATERFALL_LEGEND_TOP + legendHeight + 14)
  const height = Math.max(260, displayed.length * (compact ? 23 : 25) + 36 + gridTop)
  // Select the slowest visible request first. The row controls also work without a pointer.
  const selected =
    selection != null && selection < displayed.length
      ? selection
      : displayed.reduce(
          (longest, d, i) => (d.duration > displayed[longest].duration ? i : longest),
          0,
        )
  const chosen = displayed[selected]
  const palette = chartPalette(resolved)
  const phases = [
    ['Initial wait', chartData.wait, palette.wait],
    ['Byte to text', chartData.gap, palette.amber],
    ['Generation', chartData.gen, palette.signal],
    ['Stream tail', chartData.tail, palette.secondary],
    ['Unclassified', chartData.plain, palette.slate],
    ['Failed / cancelled', chartData.failed, palette.red],
  ] as const
  const breakdown = phases.flatMap(([name, spans, color]) => {
    const part = spans.find((span) => span.index === displayed.length - 1 - selected)
    return part ? [{ name, color, duration: part.dur }] : []
  })
  const useSeconds = chartData.spanMax >= 5000

  useEffect(() => {
    const el = ref.current!
    const c = echarts.init(el)
    const choose = ({ offsetX, offsetY }: { offsetX: number; offsetY: number }) => {
      if (!c.getOption()?.series || !c.containPixel({ gridIndex: 0 }, [offsetX, offsetY])) return
      const index = c.convertFromPixel({ yAxisIndex: 0 }, offsetY)
      const count = (c.getOption().yAxis as { data: string[] }[])[0].data.length
      if (typeof index === 'number' && index >= 0 && index < count) selectRow(count - index - 1)
    }
    c.getZr().on('click', choose)
    const syncWidth = () => {
      const next = el.clientWidth
      setChartWidth((prev) => (prev === next ? prev : next))
    }
    syncWidth()
    const watch = new ResizeObserver(() => {
      syncWidth()
      c.resize()
    })
    watch.observe(el)
    return () => {
      watch.disconnect()
      c.getZr().off('click', choose)
      c.dispose()
    }
  }, [])

  useEffect(() => {
    const c = echarts.getInstanceByDom(ref.current!)
    if (!c) return
    if (!displayed.length) {
      c.clear()
      return
    }
    const pal = chartPalette(resolved)
    const rev = [...displayed].reverse()
    const makeSeries = (name: string, spans: WaterfallSpan[], color: string, isError = false) => {
      if (!spans.length) return null
      return {
        name,
        type: 'custom' as const,
        clip: true,
        silent: false,
        itemStyle: { color },
        data: spans.map((s) => [s.index, s.start, s.end, s.dur, s.relStart, s.relEnd]),
        encode: { x: [1, 2], y: 0 },
        renderItem: (params: any, api: any) => {
          const yIndex = api.value(0)
          const startCoord = api.coord([api.value(1), yIndex])
          const endCoord = api.coord([api.value(2), yIndex])
          const band = api.size([0, 1])[1]
          const barH = Math.min(14, band * 0.56)
          const rawW = endCoord[0] - startCoord[0]
          const width = Math.max(0.6, rawW)
          const rect = echarts.graphic.clipRectByRect(
            {
              x: startCoord[0],
              y: startCoord[1] - barH / 2,
              width,
              height: barH,
            },
            {
              x: params.coordSys.x,
              y: params.coordSys.y,
              width: params.coordSys.width,
              height: params.coordSys.height,
            },
          )
          if (!rect) return null
          const startRadius =
            api.value(1) === (aligned ? 0 : api.value(4)) ? Math.min(rect.width, 6) : 0
          const endRadius =
            Math.abs(api.value(2) - (aligned ? api.value(5) - api.value(4) : api.value(5))) < 0.001
              ? Math.min(rect.width, 6)
              : 0
          return {
            type: 'rect',
            shape: { ...rect, r: [startRadius, endRadius, endRadius, startRadius] },
            style: api.style({
              fill: color,
              opacity: isError ? 0.88 : 1,
            }),
          }
        },
      }
    }

    const series = [
      makeSeries('Initial wait', chartData.wait, pal.wait),
      makeSeries('Byte to text', chartData.gap, pal.amber),
      makeSeries('Generation', chartData.gen, pal.signal),
      makeSeries('Stream tail', chartData.tail, pal.secondary),
      makeSeries('Unclassified', chartData.plain, pal.slate),
      makeSeries('Failed / cancelled', chartData.failed, pal.red, true),
    ].filter((s): s is NonNullable<typeof s> => s !== null)

    c.setOption(
      {
        animation: false,
        grid: { left: 10, right: 18, top: gridTop, bottom: 26, containLabel: true },
        tooltip: {
          trigger: 'axis',
          axisPointer: {
            type: 'shadow',
            axis: 'y',
            shadowStyle: {
              color: resolved === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)',
            },
          },
          renderMode: 'richText',
          backgroundColor: pal.tooltipBg,
          borderColor: pal.border,
          borderWidth: 1,
          textStyle: { color: pal.ink, fontSize: 12, fontFamily: CHART_FONT },
          formatter: (params: unknown) => {
            const list = params as { value: number[] }[]
            const idx = list?.[0]?.value?.[0]
            if (idx == null) return ''
            const item = rev[idx]
            if (!item) return ''
            const r = item.row
            const relStart = item.absStart - chartData.origin
            const relEnd = item.absEnd - chartData.origin
            const lines = [
              `${item.label} · ${r.status}${r.phase !== 'measure' ? ' (' + r.phase + ')' : ''} · ${r.concurrency}×`,
              `Window: ${num(relStart, 1)} → ${num(relEnd, 1)} ms (${num(item.duration, 1)} ms)`,
            ]
            if (r.status === 'ok') {
              const ttfb = r.ttfb != null && Number.isFinite(r.ttfb) ? num(r.ttfb, 1) + ' ms' : '—'
              const ttft = r.ttft != null && Number.isFinite(r.ttft) ? num(r.ttft, 1) + ' ms' : '—'
              const gap =
                Number.isFinite(r.ttfb) && Number.isFinite(r.ttft) && r.ttft >= r.ttfb
                  ? num(r.ttft - r.ttfb, 1) + ' ms'
                  : '—'
              lines.push(`TTFB: ${ttfb} · Byte→text: ${gap} · TTFT: ${ttft}`)
              if (item.lastEnd != null) {
                const tailMs = Math.max(0, item.absEnd - item.lastEnd)
                lines.push(`Stream tail: ${num(tailMs, 1)} ms`)
              }
            } else if (r.error) {
              lines.push(`Error: ${r.error}`)
            }
            return lines.join('\n')
          },
        },
        legend: {
          left: 0,
          top: WATERFALL_LEGEND_TOP,
          ...(legendWidth ? { width: legendWidth } : { right: WATERFALL_SAVE_RESERVE }),
          type: 'plain',
          padding: 0,
          itemGap: legendItemGap,
          itemWidth: 9,
          itemHeight: 9,
          icon: 'circle',
          selectedMode: true,
          textStyle: {
            color: pal.legend,
            fontSize: legendFontSize,
            lineHeight: WATERFALL_LEGEND_LINE_HEIGHT,
            fontFamily: CHART_FONT,
          },
        },
        dataZoom: [{ type: 'inside', xAxisIndex: 0, filterMode: 'none' }],
        xAxis: {
          type: 'value',
          min: 0,
          max: chartData.spanMax,
          splitNumber: compact ? 3 : 5,
          minInterval: 0.01,
          axisLabel: {
            color: pal.axis,
            fontSize: 10.5,
            fontFamily: CHART_FONT,
            hideOverlap: true,
            margin: 8,
            showMaxLabel: false,
            formatter: (v: number) => fmtOffset(v, useSeconds),
          },
          axisLine: { lineStyle: { color: pal.split } },
          splitLine: { lineStyle: { type: 'dashed', color: pal.split } },
        },
        yAxis: {
          type: 'category',
          data: chartData.labels,
          axisTick: { show: false },
          axisLine: { lineStyle: { color: pal.split } },
          axisLabel: {
            color: pal.axis,
            fontSize: 10.5,
            fontFamily: CHART_FONT,
            hideOverlap: true,
          },
        },
        series,
      },
      true,
    )
  }, [
    displayed,
    chartData,
    resolved,
    useSeconds,
    compact,
    legendWidth,
    legendFontSize,
    legendItemGap,
    gridTop,
    aligned,
  ])

  useEffect(() => {
    if (!chosen) return
    const chart = echarts.getInstanceByDom(ref.current!)
    const index = displayed.length - selected - 1
    chart?.setOption({
      yAxis: {
        splitArea: {
          show: true,
          areaStyle: {
            color: chartData.labels.map((_, i) =>
              i === index ? palette.signal + '1b' : 'transparent',
            ),
          },
        },
        axisLabel: {
          formatter: (text: string, i: number) => (i === index ? '{active|' + text + '}' : text),
          rich: {
            active: {
              color: palette.signal,
              fontWeight: 700,
              fontSize: 12,
              fontFamily: CHART_FONT,
            },
          },
        },
      },
    })
  }, [
    chosen,
    selected,
    displayed,
    chartData,
    resolved,
    gridTop,
    legendWidth,
    compact,
    palette.signal,
  ])

  const windowStart = safePage * MAX_WATERFALL_ROWS + 1
  const windowEnd = Math.min(timed.length, (safePage + 1) * MAX_WATERFALL_ROWS)
  const bounded = timed.length > MAX_WATERFALL_ROWS

  return (
    <div className="waterfall">
      <section className="card pad waterfall-main">
        <div className="waterfall-meta">
          <div>
            <h3 className="inline-title">
              Request timeline
              <InfoTip text="Select a row to inspect it. Elapsed shows concurrent requests. Aligned compares durations from zero. Scroll to zoom and drag to pan." />
            </h3>
            <div className="trace-count">
              {timed.length
                ? bounded
                  ? viewMode === 'window'
                    ? `Showing ${windowStart}–${windowEnd} of ${num(timed.length, 0)} requests`
                    : viewMode === 'slowest'
                      ? `Slowest ${displayed.length} of ${num(timed.length, 0)} requests`
                      : `Evenly sampled ${displayed.length} of ${num(timed.length, 0)} requests`
                  : `${num(timed.length, 0)} requests`
                : 'No valid request start/end intervals'}
              {timed.length > 0 && (aligned ? ' from a common start' : ' in dispatch order')}
            </div>
          </div>
          <div className="flex">
            {action}
            <div className="segmented" aria-label="Time origin" role="group">
              {[false, true].map((mode) => (
                <button
                  key={String(mode)}
                  aria-pressed={aligned === mode}
                  title={
                    mode
                      ? 'Compare durations from a common start'
                      : 'Show overlapping requests in dispatch order'
                  }
                  className={aligned === mode ? 'active' : ''}
                  onClick={() => setAligned(mode)}
                >
                  {mode ? 'Aligned' : 'Elapsed'}
                </button>
              ))}
            </div>
            {hasNonMeasure && (
              <select
                aria-label="Timeline phase filter"
                value={phaseScope}
                onChange={(e) => {
                  setPhaseScope(e.target.value as 'measure' | 'all')
                  setPage(0)
                }}
              >
                <option value="measure">Measured only</option>
                <option value="all">All attempts</option>
              </select>
            )}
            {bounded && (
              <select
                aria-label="Timeline sampling"
                value={viewMode}
                onChange={(e) => {
                  setViewMode(e.target.value as 'window' | 'slowest' | 'sampled')
                  setPage(0)
                }}
              >
                <option value="window">Window of {MAX_WATERFALL_ROWS}</option>
                <option value="slowest">Slowest {MAX_WATERFALL_ROWS}</option>
                <option value="sampled">Sampled {MAX_WATERFALL_ROWS}</option>
              </select>
            )}
            {bounded && viewMode === 'window' && (
              <span className="waterfall-pager">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage(safePage - 1)}
                >
                  Prev
                </button>
                <button
                  type="button"
                  disabled={safePage + 1 >= pageCount}
                  onClick={() => setPage(safePage + 1)}
                >
                  Next
                </button>
              </span>
            )}
          </div>
        </div>

        <div className="chart" style={{ height }}>
          <div ref={ref} style={{ height: '100%' }} />
          {displayed.length ? (
            <button
              type="button"
              className="chart-save link"
              aria-label="Download request timeline PNG"
              title="Download PNG"
              onClick={() => downloadPng(ref.current, title, resolved)}
            >
              <Download size={13} />
            </button>
          ) : (
            <div className="empty">No request start/end timings recorded</div>
          )}
        </div>
      </section>
      {chosen && (
        <aside className="card trace-detail" aria-label="Selected request">
          <div className="trace-heading">
            <strong>Request {chosen.label}</strong>
            <div>
              <button
                aria-label="Previous request"
                disabled={selected === 0}
                onClick={() => selectRow(selected - 1)}
              >
                <ChevronLeft />
              </button>
              <button
                aria-label="Next request"
                disabled={selected === displayed.length - 1}
                onClick={() => selectRow(selected + 1)}
              >
                <ChevronRight />
              </button>
            </div>
          </div>
          <div aria-live="polite">
            <div className="trace-total">
              {num(chosen.duration, 1)} <span>ms</span>
            </div>
            <small>
              {fmtOffset(chosen.absStart - chartData.origin, useSeconds)} &ndash;{' '}
              {fmtOffset(chosen.absEnd - chartData.origin, useSeconds)} from window start
            </small>
            <div className="trace-band" aria-hidden="true">
              {breakdown.map((part) => (
                <i
                  key={part.name}
                  style={{ flexGrow: part.duration, backgroundColor: part.color }}
                />
              ))}
            </div>
            {breakdown.map((part) => (
              <div className="trace-phase" key={part.name}>
                <i style={{ background: part.color }} />
                {part.name}
                <b>{num(part.duration, 1)} ms</b>
              </div>
            ))}
          </div>
          <div className="trace-footer">
            <span>{chosen.row.phase}</span>
            <span>{chosen.row.concurrency}&times; concurrency</span>
            <span>{chosen.row.status}</span>
          </div>
        </aside>
      )}
      {(missingCount > 0 || droppedCount > 0) && (
        <div className="waterfall-note">
          {missingCount > 0 &&
            `${num(missingCount, 0)} ${missingCount === 1 ? 'request lacks' : 'requests lack'} valid start/end timestamps (omitted from bars).`}
          {missingCount > 0 && droppedCount > 0 && ' '}
          {droppedCount > 0 &&
            `${num(droppedCount, 0)} dropped ${droppedCount === 1 ? 'arrival was' : 'arrivals were'} never dispatched.`}
        </div>
      )}
    </div>
  )
}

export function BudgetBars({
  items,
}: {
  items: {
    label: string
    value: string
    pct: number
    info?: string
    tone?: 'default' | 'secondary' | 'warn' | 'danger'
  }[]
}) {
  return (
    <div className="budget-list">
      {items.map((item) => (
        <div className="budget-row" key={item.label}>
          <div className="budget-meta">
            <span>
              {item.label}
              {item.info && <InfoTip text={item.info} label={'About ' + item.label} />}
            </span>
            <b>{item.value}</b>
          </div>
          <div className="budget-track">
            <i
              className={item.tone && item.tone !== 'default' ? item.tone : undefined}
              style={{ width: Math.max(0, Math.min(100, item.pct)) + '%' }}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

export function TickMeter({
  ratio,
  segments = 24,
  tone = 'secondary',
}: {
  ratio: number
  segments?: number
  tone?: 'secondary' | 'accent' | 'warn' | 'bad'
}) {
  const filled = Math.round(Math.max(0, Math.min(1, ratio)) * segments)
  return (
    <div className="tick-meter" aria-hidden="true">
      {Array.from({ length: segments }, (_, i) => (
        <i key={i} className={i < filled ? 'on' + (tone === 'secondary' ? '' : ' ' + tone) : ''} />
      ))}
    </div>
  )
}

export function Panel({
  title,
  subtitle,
  info,
  action,
  children,
}: {
  title: string
  subtitle?: string
  info?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="card pad">
      <div className="heading">
        <div>
          <h3 className="inline-title">
            {title}
            {info && <InfoTip text={info} label={'About ' + title} />}
          </h3>
          {subtitle && <small>{subtitle}</small>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

export function DetailsPanel({
  title,
  summaryLabel = 'View details',
  info,
  defaultOpen = false,
  children,
}: {
  title: string
  summaryLabel?: string
  info?: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  return (
    <details className="details-panel" open={defaultOpen}>
      <summary>
        <span className="inline-title">
          <ChevronRight size={14} className="chevron" />
          {title}
          {info && <InfoTip text={info} label={'About ' + title} />}
        </span>
        <span className="summary-meta">{summaryLabel}</span>
      </summary>
      <div className="details-body">{children}</div>
    </details>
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
      {!rows.length && <p className="empty-table">No results yet.</p>}
    </div>
  )
}

export type MetricItem =
  | [string, string, string, ReactNode]
  | [string, string, string, ReactNode, string]
  | [string, string, string, ReactNode, string | undefined, number | null | undefined]

// Tiny charts use only observed values. Sample evenly so long runs stay cheap to render.
function MetricPlot({
  values,
  index,
  ratio,
}: {
  values?: (number | null)[]
  index: number
  ratio?: number | null
}) {
  if (ratio != null && Number.isFinite(ratio)) {
    return (
      <svg className="metric-plot dial" viewBox="0 0 100 55" aria-hidden="true">
        <path
          d="M7 49 A43 43 0 0 1 93 49"
          fill="none"
          stroke="var(--line)"
          strokeWidth="10"
          strokeDasharray="2.5 2"
        />
        <path
          d="M7 49 A43 43 0 0 1 93 49"
          fill="none"
          stroke="var(--secondary)"
          strokeWidth="10"
          strokeDasharray="2.5 2"
          pathLength={135}
          style={{
            clipPath:
              'inset(0 ' +
              (ratio === 1 ? 0 : ratio === 0 ? 100 : 50 + 43 * Math.cos(Math.PI * ratio)) +
              '% 0 0)',
          }}
        />
      </svg>
    )
  }
  if (!values) return null
  const clean = values.filter((v): v is number => v != null && Number.isFinite(v))
  if (clean.length < 2) return null
  const count = Math.min(clean.length, index === 0 ? 32 : 14)
  const sample = Array.from(
    { length: count },
    (_, i) => clean[Math.round((i * (clean.length - 1)) / (count - 1))],
  )
  const max = Math.max(...sample, 1)
  const min = index ? 0 : Math.min(...sample) * 0.93
  const points = sample.map((v, i) => [
    3 + (94 * i) / (count - 1),
    49 - (43 * (v - min)) / (max - min),
  ])
  return (
    <svg className="metric-plot" viewBox="0 0 100 55" aria-hidden="true">
      {index === 0 ? (
        <>
          <polygon
            points={'3,54 ' + points.join(' ') + ' 97,54'}
            fill="currentColor"
            opacity=".09"
          />
          <polyline
            points={points.join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinejoin="round"
          />
          <circle cx="97" cy={points[count - 1][1]} r="3" fill="currentColor" />
        </>
      ) : (
        points.map(([x, y], i) =>
          index === 1 ? (
            <rect
              key={i}
              x={x - 2.6}
              y={y}
              width={5.2}
              height={53 - y}
              rx={2.6}
              fill="currentColor"
              opacity={sample[i] === max ? 1 : 0.62}
            />
          ) : (
            <path
              key={i}
              d={'M' + x + ' 52 V' + y}
              stroke="currentColor"
              strokeWidth="4"
              strokeDasharray="0.1 6"
              strokeLinecap="round"
            />
          ),
        )
      )}
    </svg>
  )
}

export function Metrics({ items, trends }: { items: MetricItem[]; trends?: (number | null)[][] }) {
  const cols = items.length === 3 ? ' cols-3' : ''
  return (
    <div className={'metrics-strip' + cols + (trends ? ' visual-metrics' : '')}>
      {items.map(([title, value, hint, icon, info, ratio], index) => (
        <div className="metric-cell" key={title}>
          <div className="metric-head">
            <span className="inline-title">
              {title}
              {info && <InfoTip text={info} label={'About ' + title} />}
            </span>
            {icon && <span className="metric-icon">{icon}</span>}
          </div>
          <strong>{value}</strong>
          <div className="metric-foot">
            <small>{hint}</small>
          </div>
          {trends ? (
            <MetricPlot values={trends[index]} index={index} ratio={ratio} />
          ) : (
            ratio != null &&
            Number.isFinite(ratio) && (
              <TickMeter
                ratio={ratio}
                tone={ratio < 0.75 ? 'bad' : ratio < 0.95 ? 'warn' : 'secondary'}
              />
            )
          )}
        </div>
      ))}
    </div>
  )
}
