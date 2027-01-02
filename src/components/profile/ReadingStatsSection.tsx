import { memo, useMemo } from 'react';
import { formatDate, translate, type Locale } from '../../lib/i18n';
import { formatDuration, getLocalDateKey } from '../../lib/utils';
import type { Annotation, BookMeta, DailyReadingStats } from '../../types/book';
import { BarChart3, BookOpen, Calendar, Clock, Flame } from '../icons/IconfontIcons';

function heatColor(level: number) {
  return `color-mix(in srgb, var(--plip-accent) ${level * 25}%, var(--plip-stat-empty))`;
}

export interface ReadingStatsSectionProps {
  books: BookMeta[];
  annotations: Annotation[];
  dailyStats: DailyReadingStats[];
  notesEnabled: boolean;
  locale: Locale;
}

export const ReadingStatsSection = memo(function ReadingStatsSection({
  books,
  annotations,
  dailyStats,
  notesEnabled,
  locale,
}: ReadingStatsSectionProps) {
  const statsMap = useMemo(() => new Map(dailyStats.map((d) => [d.date, d.seconds])), [dailyStats]);
  const todaySeconds = statsMap.get(getLocalDateKey()) ?? 0;

  const totalReadingSeconds = useMemo(
    () => dailyStats.reduce((sum, day) => sum + day.seconds, 0),
    [dailyStats],
  );
  const finishedCount = useMemo(
    () => books.filter((b) => b.finished || b.progress.percent >= 99).length,
    [books],
  );

  const streakDays = useMemo(() => {
    let streak = 0;
    const d = new Date();
    for (let i = 0; i < 365; i++) {
      const k = getLocalDateKey(d);
      if ((statsMap.get(k) ?? 0) >= 60) streak++;
      else if (i > 0) break;
      d.setDate(d.getDate() - 1);
    }
    return streak;
  }, [statsMap]);

  const last7Days = useMemo(() => {
    const arr: Array<{ date: string; label: string; minutes: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = getLocalDateKey(d);
      arr.push({
        date: key,
        label: i === 0 ? translate('今') : formatDate(d, { weekday: locale === 'en' ? 'short' : 'narrow' }),
        minutes: Math.floor((statsMap.get(key) ?? 0) / 60),
      });
    }
    return arr;
  }, [locale, statsMap]);

  const maxWeekMin = Math.max(...last7Days.map((d) => d.minutes), 10);

  const heatmapDays = useMemo(() => {
    const arr: Array<{ date: string; minutes: number; level: number }> = [];
    for (let i = 111; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = getLocalDateKey(d);
      const mins = Math.floor((statsMap.get(key) ?? 0) / 60);
      const level = mins === 0 ? 0 : mins < 10 ? 1 : mins < 30 ? 2 : mins < 60 ? 3 : 4;
      arr.push({ date: key, minutes: mins, level });
    }
    return arr;
  }, [statsMap]);

  return (
    <div className="plip-stats grid w-full gap-3 @[720px]/page:gap-4">
      <div className="grid grid-cols-2 gap-3 @[720px]/page:grid-cols-3 @[720px]/page:gap-4">
        <section className="plip-stat-card">
          <h2 className="plip-stat-label">
            <Clock aria-hidden="true" />
            {translate('今日阅读时长')}
          </h2>
          <p className="plip-stat-value">
            {todaySeconds > 0 ? formatDuration(todaySeconds) : translate('{minutes} 分钟', { minutes: 0 })}
          </p>
        </section>

        <section className="plip-stat-card">
          <h2 className="plip-stat-label">
            <Flame aria-hidden="true" />
            {translate('连续阅读打卡')}
          </h2>
          <p className="plip-stat-value">{translate('连续 {days} 天', { days: streakDays })}</p>
          <p className="plip-stat-caption">
            {translate('累计时长：{duration}', {
              duration:
                totalReadingSeconds > 0
                  ? formatDuration(totalReadingSeconds)
                  : translate('{minutes} 分钟', { minutes: 0 }),
            })}
          </p>
        </section>

        <section className="plip-stat-card col-span-full @[720px]/page:col-span-1">
          <h2 className="plip-stat-label">
            <BookOpen aria-hidden="true" />
            {translate('藏书与沉淀')}
          </h2>
          <dl className={`mt-3 grid gap-2 ${notesEnabled ? 'grid-cols-3' : 'grid-cols-2'}`}>
            {[
              { label: translate('书架藏书'), count: books.length },
              { label: translate('已读完'), count: finishedCount },
              ...(notesEnabled ? [{ label: translate('划线想法'), count: annotations.length }] : []),
            ].map(({ label, count }) => (
              <div key={label} className="flex min-w-0 flex-col gap-1">
                <dt className="plip-stat-caption">{label}</dt>
                <dd className="order-first text-2xl leading-tight font-semibold tabular-nums">{count}</dd>
              </div>
            ))}
          </dl>
          <p className="plip-stat-caption mt-3">
            {translate('统计截至 {date}', { date: formatDate(Date.now(), { dateStyle: 'medium' }) })}
          </p>
        </section>
      </div>

      <div className="grid gap-3 @[820px]/page:grid-cols-2 @[820px]/page:gap-4">
        <section className="plip-stat-card">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2 className="plip-stat-heading">
              <BarChart3 />
              {translate('近 7 天阅读 / 听书趋势')}
            </h2>
            <span className="plip-stat-caption">
              {translate('近一周合计 {minutes} 分钟', {
                minutes: last7Days.reduce((sum, day) => sum + day.minutes, 0),
              })}
            </span>
          </div>
          <ul className="mt-auto grid grid-cols-7 gap-1 pt-7">
            {last7Days.map((day) => {
              const description = translate('{date}：阅读/听书 {minutes} 分钟', {
                date: day.date,
                minutes: day.minutes,
              });
              return (
                <li key={day.date} title={description} className="min-w-0 text-center">
                  <span className="sr-only">{description}</span>
                  <div aria-hidden="true" className="mx-auto flex h-24 w-3/5 max-w-7 items-end">
                    <div
                      className="relative w-full rounded-t-md"
                      style={{
                        height: day.minutes ? `${(day.minutes / maxWeekMin) * 100}%` : 2,
                        minHeight: 2,
                        background: day.minutes ? 'var(--plip-accent)' : 'var(--plip-stat-empty)',
                      }}
                    >
                      {day.minutes > 0 && (
                        <span className="plip-stat-caption absolute inset-x-0 bottom-full mb-1">
                          {day.minutes}
                        </span>
                      )}
                    </div>
                  </div>
                  <span aria-hidden="true" className="plip-stat-caption mt-2 block">
                    {day.label}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="plip-stat-card">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h2 className="plip-stat-heading">
              <Calendar />
              {translate('阅读日历热力图（近 16 周）')}
            </h2>
            <div className="plip-stat-caption flex items-center gap-1">
              <span>{translate('少')}</span>
              {[0, 1, 2, 3, 4].map((level) => (
                <span
                  key={level}
                  aria-hidden="true"
                  className="size-2 rounded-[2px]"
                  style={{ backgroundColor: heatColor(level) }}
                />
              ))}
              <span>{translate('多')}</span>
            </div>
          </div>
          <div className="mx-auto mt-5 w-full max-w-96">
            <div className="grid grid-flow-col grid-cols-16 grid-rows-7 gap-[clamp(2px,0.4vw,5px)]">
              {heatmapDays.map((day) => (
                <div
                  key={day.date}
                  title={translate('{date}：阅读/听书 {minutes} 分钟', {
                    date: day.date,
                    minutes: day.minutes,
                  })}
                  className="aspect-square min-w-0 rounded-[3px]"
                  style={{ backgroundColor: heatColor(day.level) }}
                />
              ))}
            </div>
            <div className="plip-stat-caption mt-2 flex justify-between">
              {[heatmapDays[0], heatmapDays[heatmapDays.length - 1]].map((day) => (
                <time key={day.date} dateTime={day.date}>
                  {formatDate(new Date(day.date + 'T12:00:00'), { month: 'short', day: 'numeric' })}
                </time>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
});
