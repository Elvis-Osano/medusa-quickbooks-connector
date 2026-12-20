import { defineRouteConfig } from "@medusajs/admin-sdk";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Badge,
  Button,
  Container,
  DataTable,
  DataTablePaginationState,
  Heading,
  StatusBadge,
  Text,
  createDataTableColumnHelper,
  toast,
  useDataTable,
} from "@medusajs/ui";
import { ArrowPathMini } from "@medusajs/icons";

import { sdk } from "../../../lib/client";
import { StatCard, formatDateTime } from "../../../components/quickbooks-ui";

type PayoutIncludedTransaction = {
  balance_transaction_id: string;
  kind: string;
  amount: number;
  fee: number;
  net: number;
  type: string;
  description: string | null;
  medusa_order_id: string | null;
  categorized: boolean;
  blocker: string | null;
};

type PayoutRow = {
  id: string;
  stripe_payout_id: string;
  status: string;
  quickbooks_deposit_id: string | null;
  doc_number: string | null;
  amount: number;
  currency: string;
  arrival_date: string | null;
  ready: boolean;
  blockers: string[];
  included: PayoutIncludedTransaction[];
  summary: {
    ready: boolean;
    blockers: string[];
    sales: number;
    refunds: number;
    fees: number;
    adjustments: number;
    uncategorized: number;
  };
  error: string | null;
  last_synced_at: string | null;
};

type PayoutsResponse = {
  payouts: PayoutRow[];
  count: number;
  limit: number;
  offset: number;
  has_more: boolean;
  stripe_configured: boolean;
};

const columnHelper = createDataTableColumnHelper<PayoutRow>();

const statusColor = (status: string) => {
  if (status === "posted") return "green" as const;
  if (status === "needs_mapping") return "orange" as const;
  if (status === "error") return "red" as const;
  return "blue" as const;
};

const QuickbooksPayoutsPage = () => {
  const queryClient = useQueryClient();
  const [pagination, setPagination] = useState<DataTablePaginationState>({
    pageIndex: 0,
    pageSize: 20,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["quickbooks-payouts", pagination.pageIndex, pagination.pageSize],
    queryFn: () =>
      sdk.client.fetch<PayoutsResponse>("/admin/quickbooks/payouts", {
        query: {
          page: {
            limit: pagination.pageSize,
            offset: pagination.pageIndex * pagination.pageSize,
          },
        },
      }),
  });

  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["quickbooks-payouts"] });

  const importMutation = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{ imported?: number; skipped?: boolean; reason?: string }>(
        "/admin/quickbooks/payouts",
        { method: "POST" },
      ),
    onSuccess: (result) => {
      invalidate();
      if (result.skipped) {
        toast.warning(result.reason || "Payout import skipped");
        return;
      }
      toast.success(`Imported ${result.imported || 0} payouts`);
    },
    onError: (e: Error) => toast.error(e.message || "Unable to import payouts"),
  });

  const confirmMutation = useMutation({
    mutationFn: (payoutId: string) =>
      sdk.client.fetch<{
        skipped?: boolean;
        reason?: string;
        deposit_amount?: number;
      }>(`/admin/quickbooks/payouts/${payoutId}/confirm`, { method: "POST" }),
    onSuccess: (result) => {
      invalidate();
      if (result.skipped) {
        toast.warning(result.reason || "Confirm skipped");
        return;
      }
      toast.success(
        `Deposit posted${result.deposit_amount != null ? ` (${result.deposit_amount})` : ""}`,
      );
    },
    onError: (e: Error) => toast.error(e.message || "Unable to confirm deposit"),
  });

  const refreshMutation = useMutation({
    mutationFn: (payoutId: string) =>
      sdk.client.fetch(`/admin/quickbooks/payouts/${payoutId}`, {
        method: "POST",
      }),
    onSuccess: () => {
      invalidate();
      toast.success("Payout refreshed");
    },
    onError: (e: Error) => toast.error(e.message || "Unable to refresh payout"),
  });

  const selected = useMemo(
    () => data?.payouts.find((row) => row.stripe_payout_id === selectedId) || null,
    [data?.payouts, selectedId],
  );

  const pageStats = useMemo(() => {
    const rows = data?.payouts || [];
    return {
      ready: rows.filter((row) => row.ready).length,
      review: rows.filter((row) => row.status === "needs_mapping").length,
      posted: rows.filter((row) => row.status === "posted").length,
    };
  }, [data?.payouts]);

  const columns = useMemo(
    () => [
      columnHelper.accessor("stripe_payout_id", {
        header: "Stripe Payout",
        cell: ({ getValue, row }) => (
          <button
            type="button"
            className="font-mono text-left text-ui-fg-base hover:underline"
            onClick={() => setSelectedId(row.original.stripe_payout_id)}
          >
            {getValue()}
          </button>
        ),
      }),
      columnHelper.accessor("arrival_date", {
        header: "Arrival",
        cell: ({ getValue }) => (
          <Text size="small" leading="compact" className="text-ui-fg-subtle">
            {getValue() || "-"}
          </Text>
        ),
      }),
      columnHelper.accessor("amount", {
        header: "Net",
        cell: ({ row }) => (
          <Text size="small" leading="compact" className="font-mono">
            {row.original.amount.toFixed(2)} {row.original.currency.toUpperCase()}
          </Text>
        ),
      }),
      columnHelper.accessor("status", {
        header: "Status",
        cell: ({ getValue, row }) => (
          <div className="flex items-center gap-2">
            <Badge color={statusColor(getValue())} size="2xsmall">
              {getValue()}
            </Badge>
            {row.original.ready ? (
              <StatusBadge color="green">Ready</StatusBadge>
            ) : null}
          </div>
        ),
      }),
      columnHelper.accessor("quickbooks_deposit_id", {
        header: "QB Deposit",
        cell: ({ getValue }) =>
          getValue() ? (
            <Text size="small" leading="compact" className="font-mono">
              {getValue()}
            </Text>
          ) : (
            <StatusBadge color="grey">Not posted</StatusBadge>
          ),
      }),
      columnHelper.display({
        id: "actions",
        header: "",
        cell: ({ row }) => {
          const payoutId = row.original.stripe_payout_id;
          return (
            <div className="flex items-center gap-2">
              <Button
                size="small"
                variant="secondary"
                onClick={() => refreshMutation.mutate(payoutId)}
                isLoading={refreshMutation.isPending}
              >
                Refresh
              </Button>
              <Button
                size="small"
                variant="primary"
                disabled={!row.original.ready || row.original.status === "posted"}
                onClick={() => confirmMutation.mutate(payoutId)}
                isLoading={
                  confirmMutation.isPending &&
                  confirmMutation.variables === payoutId
                }
              >
                Confirm
              </Button>
            </div>
          );
        },
      }),
    ],
    [confirmMutation, refreshMutation],
  );

  const table = useDataTable({
    data: data?.payouts || [],
    columns,
    rowCount: data?.count || 0,
    getRowId: (row) => row.id,
    isLoading,
    pagination: {
      state: pagination,
      onPaginationChange: setPagination,
    },
  });

  return (
    <div className="flex flex-col gap-y-4">
      <Container className="p-0 overflow-hidden">
        <div className="flex flex-col gap-y-4 px-6 py-4">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div className="flex flex-col gap-y-1">
              <Heading level="h1">QuickBooks Payouts</Heading>
              <Text
                size="small"
                leading="compact"
                className="text-ui-fg-subtle"
              >
                Import Stripe payouts, review included sales and refunds, then
                confirm a deposit from clearing to bank.
              </Text>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="small"
                variant="primary"
                onClick={() => importMutation.mutate()}
                isLoading={importMutation.isPending}
              >
                Sync now
              </Button>
              <Button
                size="small"
                variant="secondary"
                onClick={invalidate}
                disabled={isLoading}
              >
                <ArrowPathMini className="size-4" />
              </Button>
            </div>
          </div>

          {!data?.stripe_configured ? (
            <Alert variant="warning">
              STRIPE_API_KEY is not configured. Set a Stripe secret key to import
              payouts.
            </Alert>
          ) : null}

          {isError ? (
            <Alert variant="error">
              {(error as Error)?.message || "Unable to load payouts."}
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <StatCard
              label="Ready to confirm"
              value={pageStats.ready}
              hint="All included sales and refunds are categorized"
            />
            <StatCard
              label="In review"
              value={pageStats.review}
              hint="Waiting on uncategorized sales or refunds"
            />
            <StatCard
              label="Posted"
              value={pageStats.posted}
              hint="Deposits already in QuickBooks"
            />
          </div>
        </div>
      </Container>

      <Container className="p-0 overflow-hidden">
        <DataTable instance={table}>
          <DataTable.Toolbar className="flex items-center justify-between px-6 py-4">
            <div className="flex flex-col gap-y-1">
              <Heading level="h2">Payout ledger</Heading>
              <Text
                size="small"
                leading="compact"
                className="text-ui-fg-subtle"
              >
                Stripe payouts stored after import start date.
              </Text>
            </div>
          </DataTable.Toolbar>
          <DataTable.Table />
          <DataTable.Pagination />
        </DataTable>
      </Container>

      {selected ? (
        <Container className="p-0 overflow-hidden">
          <div className="flex flex-col gap-y-4 px-6 py-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex flex-col gap-y-1">
                <Heading level="h2">Payout detail</Heading>
                <Text size="small" className="font-mono">
                  {selected.stripe_payout_id}
                </Text>
              </div>
              <Button
                size="small"
                variant="secondary"
                onClick={() => setSelectedId(null)}
              >
                Close
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <StatCard label="Sales" value={selected.summary.sales} />
              <StatCard label="Refunds" value={selected.summary.refunds} />
              <StatCard label="Fees" value={selected.summary.fees} />
              <StatCard
                label="Uncategorized"
                value={selected.summary.uncategorized}
              />
            </div>

            {selected.blockers.length ? (
              <Alert variant="warning">
                Not ready: {selected.blockers.join(" ")}
              </Alert>
            ) : (
              <Alert variant="success">
                Ready to confirm. Deposit net will be {selected.amount.toFixed(2)}{" "}
                {selected.currency.toUpperCase()}.
              </Alert>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-ui-border-base text-ui-fg-subtle">
                    <th className="px-2 py-2 font-normal">Kind</th>
                    <th className="px-2 py-2 font-normal">Net</th>
                    <th className="px-2 py-2 font-normal">Order</th>
                    <th className="px-2 py-2 font-normal">Status</th>
                    <th className="px-2 py-2 font-normal">Why blocked</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.included.map((row) => (
                    <tr
                      key={row.balance_transaction_id}
                      className="border-b border-ui-border-base"
                    >
                      <td className="px-2 py-2">{row.kind}</td>
                      <td className="px-2 py-2 font-mono">
                        {row.net.toFixed(2)}
                      </td>
                      <td className="px-2 py-2 font-mono">
                        {row.medusa_order_id || "-"}
                      </td>
                      <td className="px-2 py-2">
                        {row.categorized ? (
                          <StatusBadge color="green">Categorized</StatusBadge>
                        ) : (
                          <StatusBadge color="orange">Review</StatusBadge>
                        )}
                      </td>
                      <td className="px-2 py-2 text-ui-fg-subtle">
                        {row.blocker || "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Text size="small" className="text-ui-fg-subtle">
              Last synced {formatDateTime(selected.last_synced_at)}
            </Text>
          </div>
        </Container>
      ) : null}
    </div>
  );
};

export const config = defineRouteConfig({
  label: "Payouts",
  rank: 5,
});

export const handle = {
  breadcrumb: () => "Payouts",
};

export default QuickbooksPayoutsPage;
