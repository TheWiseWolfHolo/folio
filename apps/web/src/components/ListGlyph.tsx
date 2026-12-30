import React from 'react';
import {
  BookOpen,
  Bookmark,
  Briefcase,
  Calendar,
  Code,
  Compass,
  Cpu,
  Film,
  Flame,
  Folder,
  Globe,
  GraduationCap,
  Heart,
  Home,
  Inbox,
  Layers,
  Lightbulb,
  Lock,
  Music,
  Plane,
  Rocket,
  ShoppingBag,
  Sparkles,
  Star,
  Terminal,
  Users,
  Wallet,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { ListBucket, ListIcon, ListKind, ListTone } from '../lib/types';

const ICON_COMPONENTS: Record<ListIcon, LucideIcon> = {
  inbox: Inbox,
  compass: Compass,
  rocket: Rocket,
  sparkles: Sparkles,
  wrench: Wrench,
  'book-open': BookOpen,
  lightbulb: Lightbulb,
  users: Users,
  heart: Heart,
  lock: Lock,
  folder: Folder,
  layers: Layers,
  code: Code,
  terminal: Terminal,
  flame: Flame,
  bookmark: Bookmark,
  film: Film,
  music: Music,
  'shopping-bag': ShoppingBag,
  plane: Plane,
  wallet: Wallet,
  'graduation-cap': GraduationCap,
  briefcase: Briefcase,
  home: Home,
  star: Star,
  globe: Globe,
  calendar: Calendar,
  cpu: Cpu,
};

export const LIST_ICON_OPTIONS: Array<{ id: ListIcon; label: string }> = [
  { id: 'compass', label: '指南' },
  { id: 'sparkles', label: '智能' },
  { id: 'rocket', label: '项目' },
  { id: 'code', label: '代码' },
  { id: 'terminal', label: '终端' },
  { id: 'cpu', label: '硬件' },
  { id: 'layers', label: '架构' },
  { id: 'wrench', label: '修补' },
  { id: 'lightbulb', label: '灵感' },
  { id: 'book-open', label: '阅读' },
  { id: 'bookmark', label: '收藏' },
  { id: 'flame', label: '聚焦' },
  { id: 'star', label: '重要' },
  { id: 'users', label: '人际' },
  { id: 'heart', label: '健康' },
  { id: 'home', label: '日常' },
  { id: 'briefcase', label: '工作' },
  { id: 'graduation-cap', label: '学习' },
  { id: 'film', label: '影音' },
  { id: 'music', label: '音频' },
  { id: 'shopping-bag', label: '采购' },
  { id: 'wallet', label: '财务' },
  { id: 'plane', label: '出行' },
  { id: 'globe', label: '网络' },
  { id: 'calendar', label: '日程' },
  { id: 'folder', label: '归档' },
];

export const LIST_TONE_OPTIONS: Array<{ id: ListTone; label: string }> = [
  { id: 'ink', label: '石墨' },
  { id: 'vermilion', label: '朱砂' },
  { id: 'cobalt', label: '青灰' },
  { id: 'sage', label: '松绿' },
  { id: 'amber', label: '赭石' },
  { id: 'plum', label: '绛紫' },
];

export const LIST_KIND_OPTIONS: Array<{ id: Exclude<ListKind, 'system'>; label: string; hint: string }> = [
  { id: 'area', label: '长期领域', hint: '持续推进的生活或工作模块' },
  { id: 'project', label: '专项项目', hint: '有明确目标和阶段终点的事' },
  { id: 'collection', label: '收藏囤货', hint: '点子、文章、愿望单与参考' },
];

interface ListGlyphProps {
  icon?: ListIcon | string;
  tone?: ListTone | string;
  list?: ListBucket | null;
  size?: number;
  className?: string;
}

export function ListGlyph({ icon, tone, list, size = 13, className }: ListGlyphProps) {
  const resolvedIcon = ((icon ?? list?.icon ?? 'folder') as ListIcon);
  const resolvedTone = ((tone ?? list?.tone ?? 'ink') as ListTone);
  const Icon = ICON_COMPONENTS[resolvedIcon] ?? Folder;
  return (
    <Icon
      size={size}
      strokeWidth={1.7}
      aria-hidden="true"
      className={className ? `list-glyph ${className}` : 'list-glyph'}
      data-tone={resolvedTone}
    />
  );
}
