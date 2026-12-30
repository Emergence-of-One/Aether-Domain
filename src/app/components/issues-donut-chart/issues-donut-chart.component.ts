import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  PLATFORM_ID,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import * as d3 from 'd3';
import { LighthouseCategory } from '../../models/audit.model';

export type DonutCategoryKey = 'performance' | 'accessibility' | 'best-practices' | 'seo';

export interface DonutCategoryDatum {
  key: DonutCategoryKey;
  label: string;
  count: number;
  percentage: number;
  lightColor: string;
  darkColor: string;
}

const CATEGORY_META: ReadonlyArray<{
  key: DonutCategoryKey;
  label: string;
  lightColor: string;
  darkColor: string;
}> = [
  {
    key: 'performance',
    label: 'Performance',
    lightColor: '#d93e00',
    darkColor: '#ff4d00'
  },
  {
    key: 'accessibility',
    label: 'Accessibility',
    lightColor: '#0d9488',
    darkColor: '#34d399'
  },
  {
    key: 'best-practices',
    label: 'Best Practices',
    lightColor: '#0284c7',
    darkColor: '#38bdf8'
  },
  {
    key: 'seo',
    label: 'SEO',
    lightColor: '#d97706',
    darkColor: '#fbbf24'
  }
];

@Component({
  selector: 'app-issues-donut-chart',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './issues-donut-chart.component.scss',
  template: `
    <section class="donut-panel" aria-label="Issue distribution across Lighthouse categories">
      <div class="donut-panel__header">
        <div class="donut-panel__heading-group">
          <h2 class="donut-panel__title">Issue distribution by category</h2>
          <p class="donut-panel__subtitle">
            Share of identified issues across Performance, Accessibility, Best Practices, and SEO
          </p>
        </div>

        <div class="donut-panel__header-meta">
          @if (isCoreFilterActive()) {
            <button
              type="button"
              class="donut-reset-btn"
              (click)="categorySelected.emit('all')"
            >
              Show all categories
            </button>
          } @else {
            <span class="donut-panel__hint">Select a slice to filter commits</span>
          }
        </div>
      </div>

      @if (totalIssues() === 0) {
        <div class="donut-empty" role="status">
          <svg class="donut-empty__ring" viewBox="0 0 120 120" aria-hidden="true">
            <circle cx="60" cy="60" r="44" fill="none" stroke="currentColor" stroke-width="12" opacity="0.18" />
          </svg>
          <div class="donut-empty__copy">
            <strong>No issues in core Lighthouse categories</strong>
            <span>No Performance, Accessibility, Best Practices, or SEO findings were recorded in this session.</span>
          </div>
        </div>
      } @else {
        <div class="donut-panel__body">
          <!-- D3 Donut SVG Canvas -->
          <div class="donut-chart-stage">
            <svg
              #donutSvg
              class="donut-svg"
              viewBox="0 0 220 220"
              role="img"
              [attr.aria-label]="chartAriaLabel()"
            ></svg>

            <div class="donut-center" aria-live="polite">
              @if (focusedDatum(); as focused) {
                <span class="donut-center__value">{{ focused.count }}</span>
                <span class="donut-center__label">{{ focused.label }}</span>
                <span class="donut-center__pct">{{ focused.percentage }}% of total</span>
              } @else {
                <span class="donut-center__value">{{ totalIssues() }}</span>
                <span class="donut-center__label">Total issues</span>
                <span class="donut-center__pct">4 core categories</span>
              }
            </div>
          </div>

          <!-- Interactive Category Breakdown Legend -->
          <div class="donut-legend" role="list" aria-label="Category issue counts">
            @for (item of chartData(); track item.key) {
              @let isActive = activeCategory() === item.key;
              @let isHovered = hoveredKey() === item.key;
              @let isDimmed = isCoreFilterActive() && !isActive;

              <button
                type="button"
                role="listitem"
                class="donut-legend-row"
                [class.is-active]="isActive"
                [class.is-hovered]="isHovered"
                [class.is-dimmed]="isDimmed"
                [attr.aria-pressed]="isActive"
                (mouseenter)="hoveredKey.set(item.key)"
                (mouseleave)="hoveredKey.set(null)"
                (focus)="hoveredKey.set(item.key)"
                (blur)="hoveredKey.set(null)"
                (click)="onSelectCategory(item.key)"
              >
                <div class="donut-legend-row__top">
                  <div class="donut-legend-row__identity">
                    <span
                      class="donut-swatch"
                      [style.background-color]="theme() === 'dark' ? item.darkColor : item.lightColor"
                      aria-hidden="true"
                    ></span>
                    <span class="donut-legend-row__name">{{ item.label }}</span>
                  </div>

                  <div class="donut-legend-row__metrics">
                    <span class="donut-legend-row__count">
                      {{ item.count }} {{ item.count === 1 ? 'issue' : 'issues' }}
                    </span>
                    <span class="donut-legend-row__sep" aria-hidden="true">·</span>
                    <span class="donut-legend-row__pct">{{ item.percentage }}%</span>
                  </div>
                </div>

                <div class="donut-legend-row__bar-track" aria-hidden="true">
                  <div
                    class="donut-legend-row__bar-fill"
                    [style.width.%]="item.percentage"
                    [style.background-color]="theme() === 'dark' ? item.darkColor : item.lightColor"
                  ></div>
                </div>
              </button>
            }

            @if (securityCount() > 0) {
              <div class="donut-security-note">
                <span>
                  Excluding {{ securityCount() }} light security
                  {{ securityCount() === 1 ? 'finding' : 'findings' }} (selectable in filter bar below)
                </span>
              </div>
            }
          </div>
        </div>
      }
    </section>
  `
})
export class IssuesDonutChartComponent {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly svgRef = viewChild<ElementRef<SVGSVGElement>>('donutSvg');

  readonly categoryCounts = input.required<Record<LighthouseCategory, number>>();
  readonly activeCategory = input<LighthouseCategory>('all');
  readonly theme = input<'light' | 'dark'>('light');

  readonly categorySelected = output<LighthouseCategory>();
  readonly hoveredKey = signal<DonutCategoryKey | null>(null);

  readonly totalIssues = computed<number>(() => {
    const counts = this.categoryCounts();
    return CATEGORY_META.reduce((sum, meta) => sum + (counts[meta.key] ?? 0), 0);
  });

  readonly securityCount = computed<number>(() => this.categoryCounts().security ?? 0);

  readonly isCoreFilterActive = computed<boolean>(() => {
    const active = this.activeCategory();
    return (
      active === 'performance' ||
      active === 'accessibility' ||
      active === 'best-practices' ||
      active === 'seo'
    );
  });

  readonly chartData = computed<DonutCategoryDatum[]>(() => {
    const counts = this.categoryCounts();
    const total = this.totalIssues();

    return CATEGORY_META.map((meta) => {
      const count = counts[meta.key] ?? 0;
      const percentage = total > 0 ? Math.round((count / total) * 100) : 0;
      return {
        ...meta,
        count,
        percentage
      };
    });
  });

  readonly nonZeroSlices = computed<DonutCategoryDatum[]>(() =>
    this.chartData().filter((item) => item.count > 0)
  );

  readonly focusedDatum = computed<DonutCategoryDatum | null>(() => {
    const hover = this.hoveredKey();
    const active = this.activeCategory();
    const targetKey: DonutCategoryKey | null =
      hover ??
      (active === 'performance' ||
      active === 'accessibility' ||
      active === 'best-practices' ||
      active === 'seo'
        ? active
        : null);

    if (!targetKey) return null;
    return this.chartData().find((d) => d.key === targetKey) ?? null;
  });

  readonly chartAriaLabel = computed<string>(() => {
    const parts = this.chartData().map((d) => `${d.label}: ${d.count} (${d.percentage}%)`);
    return `Donut chart showing ${this.totalIssues()} total issues across ${parts.join(', ')}`;
  });

  constructor() {
    effect(() => {
      const svgEl = this.svgRef()?.nativeElement;
      const slices = this.nonZeroSlices();
      const active = this.activeCategory();
      const hovered = this.hoveredKey();
      const currentTheme = this.theme();

      if (!svgEl || !isPlatformBrowser(this.platformId)) return;
      this.renderDonut(svgEl, slices, active, hovered, currentTheme);
    });
  }

  onSelectCategory(key: DonutCategoryKey): void {
    const next: LighthouseCategory = this.activeCategory() === key ? 'all' : key;
    this.categorySelected.emit(next);
  }

  private renderDonut(
    svgEl: SVGSVGElement,
    slices: DonutCategoryDatum[],
    activeCategory: LighthouseCategory,
    hoveredKey: DonutCategoryKey | null,
    theme: 'light' | 'dark'
  ): void {
    const size = 220;
    const center = size / 2;
    const innerRadius = 60;
    const baseOuterRadius = 88;
    const expandedOuterRadius = 96;

    const svg = d3.select(svgEl);

    if (slices.length === 0) {
      svg.selectAll('g.donut-root').remove();
      return;
    }

    const root = svg
      .selectAll<SVGGElement, null>('g.donut-root')
      .data([null])
      .join('g')
      .attr('class', 'donut-root')
      .attr('transform', `translate(${center}, ${center})`);

    const pie = d3
      .pie<DonutCategoryDatum>()
      .value((d) => d.count)
      .sort(null)
      .padAngle(slices.length > 1 ? 0.032 : 0);

    const arcBase = d3
      .arc<d3.PieArcDatum<DonutCategoryDatum>>()
      .innerRadius(innerRadius)
      .outerRadius(baseOuterRadius)
      .cornerRadius(6);

    const arcExpanded = d3
      .arc<d3.PieArcDatum<DonutCategoryDatum>>()
      .innerRadius(innerRadius)
      .outerRadius(expandedOuterRadius)
      .cornerRadius(6);

    const hasCoreFilter =
      activeCategory === 'performance' ||
      activeCategory === 'accessibility' ||
      activeCategory === 'best-practices' ||
      activeCategory === 'seo';

    const arcs = pie(slices);

    const paths = root
      .selectAll<SVGPathElement, d3.PieArcDatum<DonutCategoryDatum>>('path.donut-slice')
      .data(arcs, (d) => d.data.key)
      .join('path')
      .attr('class', 'donut-slice')
      .attr('tabindex', '0')
      .attr('role', 'button')
      .attr(
        'aria-label',
        (d) => `Filter by ${d.data.label}: ${d.data.count} issues (${d.data.percentage}%)`
      )
      .attr('fill', (d) => (theme === 'dark' ? d.data.darkColor : d.data.lightColor))
      .attr('stroke', 'var(--bg-card)')
      .attr('stroke-width', 2)
      .style('cursor', 'pointer')
      .style('transition', 'opacity 180ms cubic-bezier(0.16, 1, 0.3, 1)')
      .attr('opacity', (d) => {
        if (hoveredKey) {
          return d.data.key === hoveredKey ? 1 : 0.42;
        }
        if (hasCoreFilter) {
          return d.data.key === activeCategory ? 1 : 0.38;
        }
        return 1;
      })
      .attr('d', (d) => {
        const isEmphasized = d.data.key === hoveredKey || d.data.key === activeCategory;
        return (isEmphasized ? arcExpanded(d) : arcBase(d)) ?? '';
      });

    paths
      .on('mouseenter', (_event, d) => {
        this.hoveredKey.set(d.data.key);
      })
      .on('mouseleave', () => {
        this.hoveredKey.set(null);
      })
      .on('focus', (_event, d) => {
        this.hoveredKey.set(d.data.key);
      })
      .on('blur', () => {
        this.hoveredKey.set(null);
      })
      .on('click', (_event, d) => {
        this.onSelectCategory(d.data.key);
      })
      .on('keydown', (event: KeyboardEvent, d) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          this.onSelectCategory(d.data.key);
        }
      });
  }
}
