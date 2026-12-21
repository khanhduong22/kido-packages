import { describe, it, expect } from 'bun:test';
import {
  // Utils
  cn,
  formatCurrencyVND,
  formatCompactNumber,
  // Status Badge
  getStatusBadgeConfig,
  normalizeStatusKey,
  STATUS_CONFIG_MAP,
  StatusBadge,
  // Date Range
  DATE_PRESETS,
  getDatePresetRange,
  formatDateRange,
  DateRangeFilter,
  // Stats
  StatCard,
  MetricsGrid,
  // Table
  DataTable,
  Pagination,
  // Shell
  AdminLayout,
  AdminShell,
  AdminSidebar,
  AdminHeader,
  useAdminShell,
  // UI Primitives
  Button,
  buttonVariants,
  Badge,
  badgeVariants,
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardFooter,
  Input,
  Avatar,
  AvatarImage,
  AvatarFallback,
  Dialog,
  DialogContent,
  DropdownMenu,
  Table,
  TableHeader,
  TableRow,
  TableCell,
  Breadcrumb,
  Select,
  Tooltip,
  Popover,
  Skeleton,
  Separator,
  // AI Elements
  ChainOfThought,
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  SourcesCitation,
  SourceScoreBadge,
  SourceChip,
  SourceCard,
} from './index';

describe('@kido/admin-ui Package Test Suite', () => {
  describe('1. Core Utilities & Formatting', () => {
    it('should correctly merge tailwind classes with cn()', () => {
      const result = cn('px-4 py-2', 'bg-blue-500', { 'bg-red-500': true });
      expect(result.includes('px-4')).toBeTruthy();
      expect(result.includes('py-2')).toBeTruthy();
      // tailwind-merge resolves conflicts: bg-red-500 replaces bg-blue-500
      expect(result.includes('bg-red-500')).toBeTruthy();
      expect(!result.includes('bg-blue-500')).toBeTruthy();
    });

    it('should format VND currency accurately', () => {
      const formatted = formatCurrencyVND(150000);
      expect(formatted.includes('150.000')).toBeTruthy();
      expect(formatted.includes('₫') || formatted.includes('VND')).toBeTruthy();
    });

    it('should format compact numbers in Vietnamese', () => {
      const compact1 = formatCompactNumber(1500);
      expect(compact1.length > 0).toBeTruthy();

      const compact2 = formatCompactNumber(2500000);
      expect(compact2.includes('2,5') || compact2.includes('2.5') || compact2.includes('tr')).toBeTruthy();
    });
  });

  describe('2. SME StatusBadge Configuration & Mapping', () => {
    it('should normalize status keys reliably', () => {
      expect(normalizeStatusKey('pending')).toBe('PENDING');
      expect(normalizeStatusKey('in-progress')).toBe('IN_PROGRESS');
      expect(normalizeStatusKey('  paid  ')).toBe('PAID');
    });

    it('should resolve standard SME statuses', () => {
      const pending = getStatusBadgeConfig('PENDING');
      expect(pending.label).toBe('Chờ xử lý');
      expect(pending.variant).toBe('warning');
      expect(pending.dotColor.includes('amber')).toBeTruthy();

      const processing = getStatusBadgeConfig('PROCESSING');
      expect(processing.label).toBe('Đang thực hiện');
      expect(processing.variant).toBe('info');

      const completed = getStatusBadgeConfig('COMPLETED');
      expect(completed.label).toBe('Hoàn thành');
      expect(completed.variant).toBe('success');

      const cancelled = getStatusBadgeConfig('CANCELLED');
      expect(cancelled.label).toBe('Đã hủy');
      expect(cancelled.variant).toBe('destructive');

      const paid = getStatusBadgeConfig('PAID');
      expect(paid.label).toBe('Đã thanh toán');
      expect(paid.variant).toBe('success');

      const unpaid = getStatusBadgeConfig('UNPAID');
      expect(unpaid.label).toBe('Chưa thanh toán');
      expect(unpaid.variant).toBe('warning');

      const refunded = getStatusBadgeConfig('REFUNDED');
      expect(refunded.label).toBe('Đã hoàn tiền');
      expect(refunded.variant).toBe('purple');

      const shipping = getStatusBadgeConfig('SHIPPING');
      expect(shipping.label).toBe('Đang giao hàng');
      expect(shipping.variant).toBe('info');

      const delivered = getStatusBadgeConfig('DELIVERED');
      expect(delivered.label).toBe('Đã giao hàng');
      expect(delivered.variant).toBe('success');
    });

    it('should fallback gracefully for Vietnamese textual inputs', () => {
      const config1 = getStatusBadgeConfig('Chờ xác nhận');
      expect(config1.label).toBe('Chờ xử lý');

      const config2 = getStatusBadgeConfig('Đang giao hàng tận nơi');
      expect(config2.label).toBe('Đang giao hàng');

      const config3 = getStatusBadgeConfig('Đã hủy đơn bởi khách');
      expect(config3.label).toBe('Đã hủy');
    });

    it('should provide default fallback for unknown statuses', () => {
      const config = getStatusBadgeConfig('CUSTOM_STATE_XYZ');
      expect(config.label).toBe('CUSTOM_STATE_XYZ');
      expect(config.variant).toBe('secondary');
    });
  });

  describe('3. DateRangeFilter Presets & Formatting', () => {
    it('should have 7 standard SME date presets defined', () => {
      expect(DATE_PRESETS.length).toBe(7);
      const keys = DATE_PRESETS.map((p) => p.key);
      expect(keys).toEqual([
        'today',
        'yesterday',
        'last7days',
        'last30days',
        'thisMonth',
        'lastMonth',
        'all',
      ]);
    });

    it('should compute valid date range for "today"', () => {
      const range = getDatePresetRange('today');
      expect(range.from).toBeTruthy();
      expect(range.to).toBeTruthy();
      expect(range.from).toBe(range.to);
      expect(range.from!).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should compute valid date range for "last7days"', () => {
      const range = getDatePresetRange('last7days');
      expect(range.from).toBeTruthy();
      expect(range.to).toBeTruthy();
      expect(range.from).not.toBe(range.to);
      const fromDate = new Date(range.from!);
      const toDate = new Date(range.to!);
      expect(fromDate < toDate).toBeTruthy();
    });

    it('should format date range label appropriately', () => {
      expect(formatDateRange(null)).toBe('Tất cả thời gian');
      expect(formatDateRange({ from: null, to: null })).toBe('Tất cả thời gian');
      expect(formatDateRange({ from: '2026-09-01', to: '2026-09-30', preset: 'thisMonth' })).toBe('Tháng này');
      expect(formatDateRange({ from: '2026-09-15', to: '2026-09-15' })).toBe('15/09/2026');
      expect(formatDateRange({ from: '2026-09-01', to: '2026-09-15' })).toBe('01/09/2026 - 15/09/2026');
    });
  });

  describe('4. Component Exports & Integrity Verification', () => {
    it('should properly export all UI Primitives', () => {
      expect(Button, 'Button should be defined').toBeTruthy();
      expect(buttonVariants, 'buttonVariants should be defined').toBeTruthy();
      expect(Badge, 'Badge should be defined').toBeTruthy();
      expect(badgeVariants, 'badgeVariants should be defined').toBeTruthy();
      expect(Card, 'Card should be defined').toBeTruthy();
      expect(CardHeader, 'CardHeader should be defined').toBeTruthy();
      expect(CardTitle, 'CardTitle should be defined').toBeTruthy();
      expect(CardContent, 'CardContent should be defined').toBeTruthy();
      expect(CardFooter, 'CardFooter should be defined').toBeTruthy();
      expect(Input, 'Input should be defined').toBeTruthy();
      expect(Avatar, 'Avatar should be defined').toBeTruthy();
      expect(AvatarImage, 'AvatarImage should be defined').toBeTruthy();
      expect(AvatarFallback, 'AvatarFallback should be defined').toBeTruthy();
      expect(Dialog, 'Dialog should be defined').toBeTruthy();
      expect(DialogContent, 'DialogContent should be defined').toBeTruthy();
      expect(DropdownMenu, 'DropdownMenu should be defined').toBeTruthy();
      expect(Table, 'Table should be defined').toBeTruthy();
      expect(TableHeader, 'TableHeader should be defined').toBeTruthy();
      expect(TableRow, 'TableRow should be defined').toBeTruthy();
      expect(TableCell, 'TableCell should be defined').toBeTruthy();
      expect(Breadcrumb, 'Breadcrumb should be defined').toBeTruthy();
      expect(Select, 'Select should be defined').toBeTruthy();
      expect(Tooltip, 'Tooltip should be defined').toBeTruthy();
      expect(Popover, 'Popover should be defined').toBeTruthy();
      expect(Skeleton, 'Skeleton should be defined').toBeTruthy();
      expect(Separator, 'Separator should be defined').toBeTruthy();
    });

    it('should properly export all Admin & Business Components', () => {
      expect(StatusBadge, 'StatusBadge should be defined').toBeTruthy();
      expect(StatCard, 'StatCard should be defined').toBeTruthy();
      expect(MetricsGrid, 'MetricsGrid should be defined').toBeTruthy();
      expect(DateRangeFilter, 'DateRangeFilter should be defined').toBeTruthy();
      expect(DataTable, 'DataTable should be defined').toBeTruthy();
      expect(Pagination, 'Pagination should be defined').toBeTruthy();
      expect(AdminLayout, 'AdminLayout should be defined').toBeTruthy();
      expect(AdminShell, 'AdminShell should be defined').toBeTruthy();
      expect(AdminSidebar, 'AdminSidebar should be defined').toBeTruthy();
      expect(AdminHeader, 'AdminHeader should be defined').toBeTruthy();
      expect(useAdminShell, 'useAdminShell should be defined').toBeTruthy();
      expect(AdminShell, 'AdminShell should alias AdminLayout').toBe(AdminLayout);
    });

    it('should properly export all AI Elements (Chain-of-Thought, Trace, SourcesCitation)', () => {
      expect(ChainOfThought, 'ChainOfThought should be defined').toBeTruthy();
      expect(Trace, 'Trace should be defined').toBeTruthy();
      expect(TraceLine, 'TraceLine should be defined').toBeTruthy();
      expect(TraceIcon, 'TraceIcon should be defined').toBeTruthy();
      expect(TraceTitle, 'TraceTitle should be defined').toBeTruthy();
      expect(TraceDescription, 'TraceDescription should be defined').toBeTruthy();
      expect(TraceCollapsible, 'TraceCollapsible should be defined').toBeTruthy();
      expect(TraceCollapsibleTrigger, 'TraceCollapsibleTrigger should be defined').toBeTruthy();
      expect(TraceCollapsibleContent, 'TraceCollapsibleContent should be defined').toBeTruthy();
      expect(SourcesCitation, 'SourcesCitation should be defined').toBeTruthy();
      expect(SourceScoreBadge, 'SourceScoreBadge should be defined').toBeTruthy();
      expect(SourceChip, 'SourceChip should be defined').toBeTruthy();
      expect(SourceCard, 'SourceCard should be defined').toBeTruthy();
    });
  });
});
