import type { FormEvent } from "react";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Container,
  FocusModal,
  Heading,
  Input,
  InlineTip,
  Label,
  Select,
  StatusBadge,
  Tabs,
  Text,
  toast,
} from "@medusajs/ui";
import { useSearchParams } from "react-router-dom";

import { sdk } from "../lib/client";
import { SectionHeader } from "./quickbooks-ui";

type MappingOption = {
  id?: string | null;
  name?: string | null;
  fullyQualifiedName?: string | null;
  accountType?: string | null;
  accountSubType?: string | null;
  type?: string | null;
  displayName?: string | null;
  companyName?: string | null;
};

type QuickbooksStatus = {
  configured: boolean;
  connected: boolean;
  needsReconnect?: boolean;
  connectionStatus?: "connected" | "disconnected" | "error";
  missingKeys?: string[];
  environment?: string;
  redirectUri?: string;
  realmId?: string;
  expiresAt?: string;
  connectedAt?: string;
  companyName?: string | null;
  company?: Record<string, unknown> | null;
  incomeAccounts?: MappingOption[];
  bankAccounts?: MappingOption[];
  otherCurrentAssetAccounts?: MappingOption[];
  expenseAccounts?: MappingOption[];
  items?: MappingOption[];
  customers?: MappingOption[];
  selectedIncomeAccountId?: string | null;
  selectedIncomeAccountName?: string | null;
  selectedClearingAccountId?: string | null;
  selectedClearingAccountName?: string | null;
  selectedBankAccountId?: string | null;
  selectedBankAccountName?: string | null;
  selectedUndepositedFundsAccountId?: string | null;
  selectedUndepositedFundsAccountName?: string | null;
  selectedFeesAccountId?: string | null;
  selectedFeesAccountName?: string | null;
  selectedRefundsAccountId?: string | null;
  selectedRefundsAccountName?: string | null;
  selectedAdjustmentsAccountId?: string | null;
  selectedAdjustmentsAccountName?: string | null;
  selectedShippingItemId?: string | null;
  selectedShippingItemName?: string | null;
  selectedDiscountItemId?: string | null;
  selectedDiscountItemName?: string | null;
  selectedDefaultSalesItemId?: string | null;
  selectedDefaultSalesItemName?: string | null;
  selectedDefaultCustomerId?: string | null;
  selectedDefaultCustomerName?: string | null;
  selectedImportStartDate?: string | null;
  autoPost?: boolean;
  selectedPriceCurrency?: string | null;
  availableCurrencies?: Array<{ code: string; isDefault: boolean }>;
  selectedOrderTaxTreatment?: string | null;
  selectedOrderTaxCodeId?: string | null;
  selectedOrderTaxCodeName?: string | null;
  selectedOrderDocNumberPrefix?: string | null;
  selectedOrderTaxCodeMappings?: Record<string, { id: string; name?: string | null }>;
  medusaTaxCombinations?: MedusaTaxCombination[];
  taxCodes?: QuickbooksTaxCode[];
  mappingsReady?: boolean;
  missingMappings?: string[];
  companyError?: string;
  error?: string;
};

const optionLabel = (option: MappingOption) =>
  option.fullyQualifiedName ||
  option.displayName ||
  option.companyName ||
  option.name ||
  option.id ||
  "";

const MappingSelect = ({
  label,
  value,
  onChange,
  options,
  placeholder,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: MappingOption[];
  placeholder: string;
  hint?: string;
}) => (
  <div className="flex flex-col gap-2">
    <Label size="small" weight="plus">
      {label}
    </Label>
    <Select value={value} onValueChange={onChange}>
      <Select.Trigger>
        <Select.Value placeholder={placeholder} />
      </Select.Trigger>
      <Select.Content>
        {options
          .filter((option) => option.id)
          .map((option) => (
            <Select.Item key={option.id || ""} value={option.id || ""}>
              {optionLabel(option)}
              {option.accountSubType ? ` (${option.accountSubType})` : ""}
            </Select.Item>
          ))}
      </Select.Content>
    </Select>
    {hint ? (
      <Text size="xsmall" leading="compact" className="text-ui-fg-subtle">
        {hint}
      </Text>
    ) : null}
  </div>
);

type QuickbooksTaxCode = {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  taxable?: boolean;
  /** Total sales rate in percent; null when a component rate is unknown. */
  salesRate?: number | null;
  salesRates?: Array<{ id: string; name: string; rate: number | null }>;
};

type MedusaTaxCombination = {
  key: string;
  label: string;
  rate: number;
  source: "tax_region" | "exempt" | "none" | "order";
};

const UNMAPPED_TAX_CODE = "__unmapped__";

const formatPercent = (rate: number) =>
  `${Math.round(rate * 10000) / 10000}%`;

const describeQuickbooksTaxCode = (code: QuickbooksTaxCode) => {
  const rate =
    typeof code.salesRate === "number" ? ` — ${formatPercent(code.salesRate)}` : "";
  const components =
    (code.salesRates?.length || 0) > 1
      ? ` (${code.salesRates!.map((r) => r.name).join(" + ")})`
      : "";
  return `${code.name || code.id}${rate}${components}`;
};

const TAX_COMBINATION_SOURCE_LABEL: Record<MedusaTaxCombination["source"], string> = {
  tax_region: "Medusa tax region",
  order: "Found on recent orders",
  exempt: "Tax exempt",
  none: "Lines without tax",
};

/** QuickBooks code with the same total rate, when exactly one matches. */
const suggestQuickbooksTaxCode = (
  combination: MedusaTaxCombination,
  taxCodes: QuickbooksTaxCode[],
) => {
  const matches = taxCodes.filter(
    (code) =>
      code.id &&
      typeof code.salesRate === "number" &&
      Math.abs(code.salesRate - combination.rate) < 0.0001,
  );
  return matches.length === 1 ? matches[0].id || "" : "";
};

const ORDER_TAX_TREATMENTS = [
  { value: "out_of_scope", label: "Out of scope" },
  { value: "inclusive", label: "Inclusive of tax" },
  { value: "exclusive", label: "Exclusive of tax" },
];

type CompanyAddressForm = {
  Line1: string;
  City: string;
  CountrySubDivisionCode: string;
  PostalCode: string;
  Country: string;
};

type CompanyFormState = {
  CompanyName: string;
  LegalName: string;
  CompanyEmail: string;
  PrimaryPhone: string;
  Website: string;
  CustomerCommunicationEmail: string;
  CompanyAddr: CompanyAddressForm;
  LegalAddr: CompanyAddressForm;
  CustomerCommunicationAddr: CompanyAddressForm;
};

const asRecord = (value: unknown) => {
  if (value && typeof value === "object") {
    return value as Record<string, unknown>;
  }

  return null;
};

const formatValue = (value: unknown) => {
  if (value === null || value === undefined || value === "") {
    return "-";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return JSON.stringify(value);
};

const formatAddress = (value: unknown) => {
  const address = asRecord(value);

  if (!address) {
    return "-";
  }

  const parts = [
    address.Line1,
    address.Line2,
    address.City,
    address.CountrySubDivisionCode,
    address.PostalCode,
    address.Country,
  ]
    .filter(Boolean)
    .map((part) => String(part));

  return parts.length ? parts.join(", ") : "-";
};

const addressToForm = (value: unknown): CompanyAddressForm => {
  const address = asRecord(value);

  return {
    Line1: String(address?.Line1 || ""),
    City: String(address?.City || ""),
    CountrySubDivisionCode: String(address?.CountrySubDivisionCode || ""),
    PostalCode: String(address?.PostalCode || ""),
    Country: String(address?.Country || ""),
  };
};

const companyToForm = (
  company: Record<string, unknown> | null,
): CompanyFormState => ({
  CompanyName: String(company?.CompanyName || ""),
  LegalName: String(company?.LegalName || ""),
  CompanyEmail: String(asRecord(company?.Email)?.Address || ""),
  PrimaryPhone: String(asRecord(company?.PrimaryPhone)?.FreeFormNumber || ""),
  Website: String(asRecord(company?.WebAddr)?.URI || ""),
  CustomerCommunicationEmail: String(
    asRecord(company?.CustomerCommunicationEmailAddr)?.Address || "",
  ),
  CompanyAddr: addressToForm(company?.CompanyAddr),
  LegalAddr: addressToForm(company?.LegalAddr),
  CustomerCommunicationAddr: addressToForm(company?.CustomerCommunicationAddr),
});

const Field = ({
  label,
  value,
  onChange,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
}) => (
  <label className="flex flex-col gap-2">
    <Label size="small" weight="plus">
      {label}
    </Label>
    <Input
      value={value}
      type={type}
      className="w-full"
      onChange={(event) => onChange(event.target.value)}
    />
  </label>
);

const SummaryRow = ({ label, value }: { label: string; value: unknown }) => (
  <div className="grid grid-cols-1 gap-1 py-4 md:grid-cols-[220px_1fr] md:gap-4">
    <Text
      size="small"
      leading="compact"
      weight="plus"
      className="text-ui-fg-subtle"
    >
      {label}
    </Text>
    <Text size="small" leading="compact">
      {formatValue(value)}
    </Text>
  </div>
);

const AddressEditor = ({
  title,
  value,
  onChange,
}: {
  title: string;
  value: CompanyAddressForm;
  onChange: (field: keyof CompanyAddressForm, value: string) => void;
}) => (
  <div className="rounded-md border border-ui-border-base p-4">
    <Heading level="h3">{title}</Heading>
    <div className="mt-4 grid grid-cols-1 gap-4">
      <Field
        label="Line 1"
        value={value.Line1}
        onChange={(nextValue) => onChange("Line1", nextValue)}
      />
      <Field
        label="City"
        value={value.City}
        onChange={(nextValue) => onChange("City", nextValue)}
      />
      <Field
        label="State / Province"
        value={value.CountrySubDivisionCode}
        onChange={(nextValue) => onChange("CountrySubDivisionCode", nextValue)}
      />
      <Field
        label="Postal code"
        value={value.PostalCode}
        onChange={(nextValue) => onChange("PostalCode", nextValue)}
      />
      <Field
        label="Country"
        value={value.Country}
        onChange={(nextValue) => onChange("Country", nextValue)}
      />
    </div>
  </div>
);

const QuickbooksSettingsPage = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [selectedIncomeAccountId, setSelectedIncomeAccountId] = useState("");
  const [selectedPriceCurrency, setSelectedPriceCurrency] = useState("");
  const [selectedOrderTaxTreatment, setSelectedOrderTaxTreatment] =
    useState("");
  const [selectedOrderTaxCodeId, setSelectedOrderTaxCodeId] = useState("");
  const [taxCodeMappings, setTaxCodeMappings] = useState<Record<string, string>>(
    {},
  );
  const [selectedOrderDocNumberPrefix, setSelectedOrderDocNumberPrefix] =
    useState("");
  const [selectedClearingAccountId, setSelectedClearingAccountId] = useState("");
  const [selectedBankAccountId, setSelectedBankAccountId] = useState("");
  const [
    selectedUndepositedFundsAccountId,
    setSelectedUndepositedFundsAccountId,
  ] = useState("");
  const [selectedFeesAccountId, setSelectedFeesAccountId] = useState("");
  const [selectedRefundsAccountId, setSelectedRefundsAccountId] = useState("");
  const [selectedAdjustmentsAccountId, setSelectedAdjustmentsAccountId] =
    useState("");
  const [selectedShippingItemId, setSelectedShippingItemId] = useState("");
  const [selectedDiscountItemId, setSelectedDiscountItemId] = useState("");
  const [selectedDefaultSalesItemId, setSelectedDefaultSalesItemId] =
    useState("");
  const [selectedDefaultCustomerId, setSelectedDefaultCustomerId] =
    useState("");
  const [selectedImportStartDate, setSelectedImportStartDate] = useState("");
  const [autoPost, setAutoPost] = useState(true);
  const [companyForm, setCompanyForm] = useState<CompanyFormState>(() =>
    companyToForm(null),
  );
  const [callbackError, setCallbackError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: ["quickbooks-status"],
    queryFn: () =>
      sdk.client.fetch<QuickbooksStatus>("/admin/quickbooks/status"),
  });

  const status = statusQuery.data;

  const refreshStatus = () =>
    queryClient.invalidateQueries({ queryKey: ["quickbooks-status"] });

  useEffect(() => {
    const state = searchParams.get("quickbooks");
    const errorMessage = searchParams.get("message");

    if (!state) {
      return;
    }

    if (state === "connected") {
      setCallbackError(null);
      toast.success("QuickBooks connected successfully.");
    } else if (state === "error") {
      const message = errorMessage || "QuickBooks connection failed.";
      setCallbackError(message);
      toast.error(message);
    }

    const next = new URLSearchParams(searchParams);
    next.delete("quickbooks");
    next.delete("message");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    setCompanyForm(companyToForm(asRecord(status?.company)));
  }, [status?.company]);

  useEffect(() => {
    setSelectedIncomeAccountId(status?.selectedIncomeAccountId || "");
  }, [status?.selectedIncomeAccountId]);

  useEffect(() => {
    setSelectedPriceCurrency(status?.selectedPriceCurrency || "");
  }, [status?.selectedPriceCurrency]);

  useEffect(() => {
    setSelectedOrderTaxTreatment(status?.selectedOrderTaxTreatment || "");
  }, [status?.selectedOrderTaxTreatment]);

  useEffect(() => {
    setSelectedOrderTaxCodeId(status?.selectedOrderTaxCodeId || "");
  }, [status?.selectedOrderTaxCodeId]);

  const savedTaxCodeMappings = status?.selectedOrderTaxCodeMappings;
  useEffect(() => {
    setTaxCodeMappings(
      Object.fromEntries(
        Object.entries(savedTaxCodeMappings || {}).map(([key, mapping]) => [
          key,
          mapping.id,
        ]),
      ),
    );
  }, [savedTaxCodeMappings]);

  const availableTaxCodes = useMemo(
    () => (status?.taxCodes || []).filter((code) => code.id),
    [status?.taxCodes],
  );
  const medusaTaxCombinations = status?.medusaTaxCombinations || [];
  const unmappedTaxCombinations = medusaTaxCombinations.filter(
    (combination) => !taxCodeMappings[combination.key],
  );

  useEffect(() => {
    setSelectedOrderDocNumberPrefix(
      status?.selectedOrderDocNumberPrefix || "",
    );
  }, [status?.selectedOrderDocNumberPrefix]);

  useEffect(() => {
    setSelectedClearingAccountId(status?.selectedClearingAccountId || "");
  }, [status?.selectedClearingAccountId]);

  useEffect(() => {
    setSelectedBankAccountId(status?.selectedBankAccountId || "");
  }, [status?.selectedBankAccountId]);

  useEffect(() => {
    setSelectedUndepositedFundsAccountId(
      status?.selectedUndepositedFundsAccountId || "",
    );
  }, [status?.selectedUndepositedFundsAccountId]);

  useEffect(() => {
    setSelectedFeesAccountId(status?.selectedFeesAccountId || "");
  }, [status?.selectedFeesAccountId]);

  useEffect(() => {
    setSelectedRefundsAccountId(status?.selectedRefundsAccountId || "");
  }, [status?.selectedRefundsAccountId]);

  useEffect(() => {
    setSelectedAdjustmentsAccountId(status?.selectedAdjustmentsAccountId || "");
  }, [status?.selectedAdjustmentsAccountId]);

  useEffect(() => {
    setSelectedShippingItemId(status?.selectedShippingItemId || "");
  }, [status?.selectedShippingItemId]);

  useEffect(() => {
    setSelectedDiscountItemId(status?.selectedDiscountItemId || "");
  }, [status?.selectedDiscountItemId]);

  useEffect(() => {
    setSelectedDefaultSalesItemId(status?.selectedDefaultSalesItemId || "");
  }, [status?.selectedDefaultSalesItemId]);

  useEffect(() => {
    setSelectedDefaultCustomerId(status?.selectedDefaultCustomerId || "");
  }, [status?.selectedDefaultCustomerId]);

  useEffect(() => {
    setSelectedImportStartDate(status?.selectedImportStartDate || "");
  }, [status?.selectedImportStartDate]);

  useEffect(() => {
    setAutoPost(status?.autoPost !== false);
  }, [status?.autoPost]);

  const mutationErrorMessage = (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback;

  const connectMutation = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{
        url?: string;
        missingKeys?: string[];
        redirectUri?: string;
      }>("/admin/quickbooks/connect"),
    onSuccess: (result) => {
      if (!result.url) {
        toast.error(
          result.missingKeys?.length
            ? `Missing backend configuration: ${result.missingKeys.join(", ")}`
            : "Unable to start the QuickBooks connection flow.",
        );
        return;
      }

      window.location.href = result.url;
    },
    onError: (error) => {
      toast.error(mutationErrorMessage(error, "Unable to start QuickBooks OAuth."));
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      sdk.client.fetch("/admin/quickbooks/disconnect", {
        method: "POST",
      }),
    onSuccess: async () => {
      toast.success("QuickBooks disconnected.");
      setIsEditorOpen(false);
      await refreshStatus();
    },
    onError: (error) => {
      toast.error(mutationErrorMessage(error, "Unable to disconnect QuickBooks."));
    },
  });

  const saveCompanyMutation = useMutation({
    mutationFn: (form: CompanyFormState) =>
      sdk.client.fetch<{ message?: string }>("/admin/quickbooks/company", {
        method: "POST",
        body: form,
      }),
    onSuccess: async () => {
      toast.success("QuickBooks company info updated.");
      setIsEditorOpen(false);
      await refreshStatus();
    },
    onError: (error) => {
      toast.error(
        mutationErrorMessage(error, "Unable to update QuickBooks company info."),
      );
    },
  });

  const saveSyncSettingsMutation = useMutation({
    mutationFn: (input: {
      incomeAccountId: string;
      priceCurrency: string;
      orderTaxTreatment: string;
      orderTaxCodeId: string;
      orderTaxCodeMappings: Record<string, string> | null;
      orderDocNumberPrefix: string;
    }) =>
      sdk.client.fetch<{ message?: string }>("/admin/quickbooks/settings", {
        method: "POST",
        body: {
          ...(input.incomeAccountId
            ? { quickbooks_product_income_account_id: input.incomeAccountId }
            : {}),
          ...(input.priceCurrency
            ? { quickbooks_price_currency: input.priceCurrency }
            : {}),
          ...(input.orderTaxTreatment
            ? { quickbooks_order_tax_treatment: input.orderTaxTreatment }
            : {}),
          ...(input.orderTaxCodeId
            ? { quickbooks_order_tax_code_id: input.orderTaxCodeId }
            : {}),
          ...(input.orderTaxCodeMappings
            ? { quickbooks_order_tax_code_mappings: input.orderTaxCodeMappings }
            : {}),
          quickbooks_order_doc_number_prefix: input.orderDocNumberPrefix,
        },
      }),
    onSuccess: async () => {
      toast.success("QuickBooks product sync settings updated.");
      await refreshStatus();
    },
    onError: (error) => {
      toast.error(
        mutationErrorMessage(error, "Unable to update QuickBooks sync settings."),
      );
    },
  });

  const saveAccountMappingsMutation = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{ message?: string }>("/admin/quickbooks/settings", {
        method: "POST",
        body: {
          quickbooks_product_income_account_id: selectedIncomeAccountId,
          clearing_account_id: selectedClearingAccountId,
          bank_account_id: selectedBankAccountId,
          undeposited_funds_account_id: selectedUndepositedFundsAccountId,
          fees_account_id: selectedFeesAccountId,
          refunds_account_id: selectedRefundsAccountId,
          adjustments_account_id: selectedAdjustmentsAccountId,
          shipping_item_id: selectedShippingItemId,
          discount_item_id: selectedDiscountItemId,
          default_sales_item_id: selectedDefaultSalesItemId,
          default_customer_id: selectedDefaultCustomerId,
          import_start_date: selectedImportStartDate,
          auto_post: autoPost,
        },
      }),
    onSuccess: async () => {
      toast.success("QuickBooks account mappings updated.");
      await refreshStatus();
    },
    onError: (error) => {
      toast.error(
        mutationErrorMessage(
          error,
          "Unable to update QuickBooks account mappings.",
        ),
      );
    },
  });

  const copyRedirectUri = async () => {
    if (!status?.redirectUri) {
      return;
    }

    try {
      await navigator.clipboard.writeText(status.redirectUri);
      toast.success("Redirect URI copied.");
    } catch {
      toast.error("Unable to copy redirect URI.");
    }
  };

  const updateAddressField = (
    key: keyof Pick<
      CompanyFormState,
      "CompanyAddr" | "LegalAddr" | "CustomerCommunicationAddr"
    >,
    field: keyof CompanyAddressForm,
    value: string,
  ) => {
    setCompanyForm((current) => ({
      ...current,
      [key]: {
        ...current[key],
        [field]: value,
      },
    }));
  };

  const handleSaveCompany = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveCompanyMutation.mutate(companyForm);
  };

  const handleSaveSyncSettings = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveSyncSettingsMutation.mutate({
      incomeAccountId: selectedIncomeAccountId,
      priceCurrency: selectedPriceCurrency,
      orderTaxTreatment: selectedOrderTaxTreatment,
      orderTaxCodeId:
        selectedOrderTaxTreatment === "exclusive" ? selectedOrderTaxCodeId : "",
      orderTaxCodeMappings:
        selectedOrderTaxTreatment === "exclusive" ? taxCodeMappings : null,
      orderDocNumberPrefix: selectedOrderDocNumberPrefix,
    });
  };

  const handleSaveAccountMappings = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveAccountMappingsMutation.mutate();
  };

  const companyInfo = asRecord(status?.company);
  const companyName =
    status?.companyName ||
    String(companyInfo?.CompanyName || companyInfo?.LegalName || "") ||
    "QuickBooks company";
  const needsReconnect = !!status?.needsReconnect;
  const canDisconnect = !!status?.connected || needsReconnect;
  const environmentLabel =
    status?.environment === "production" ? "Production" : "Sandbox";
  const topTipVariant = !status?.configured
    ? "warning"
    : needsReconnect || status?.error || status?.companyError
      ? "error"
      : status?.connected
        ? "success"
        : "info";
  const topTipLabel = !status?.configured
    ? "QuickBooks setup incomplete"
    : needsReconnect
      ? "QuickBooks needs reconnect"
      : status?.error || status?.companyError
        ? "QuickBooks needs attention"
        : status?.connected
          ? "QuickBooks connected"
          : "QuickBooks not connected";

  const incomeAccounts = useMemo(
    () =>
      (status?.incomeAccounts || []).filter(
        (account) => account.id || account.name,
      ),
    [status?.incomeAccounts],
  );
  const bankAccounts = status?.bankAccounts || [];
  const otherCurrentAssetAccounts = status?.otherCurrentAssetAccounts || [];
  const expenseAccounts = status?.expenseAccounts || [];
  const clearingAccountOptions = [...otherCurrentAssetAccounts, ...bankAccounts];
  const refundAccountOptions = [...incomeAccounts, ...expenseAccounts];
  const itemOptions = status?.items || [];
  const customerOptions = status?.customers || [];

  return (
    <div className="flex flex-col gap-y-4">
      <Container className="p-0 overflow-hidden">
        <div className="flex flex-col gap-4 px-6 py-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex flex-col gap-y-1">
            <Heading level="h1">QuickBooks Settings</Heading>
            <Text size="small" leading="compact" className="text-ui-fg-subtle">
              Manage your QuickBooks connection and company details.
            </Text>
          </div>

          <div className="flex flex-wrap items-center gap-2 lg:justify-end">
            {needsReconnect ? (
              <StatusBadge color="orange">Needs reconnect</StatusBadge>
            ) : (
              <StatusBadge color={status?.connected ? "green" : "grey"}>
                {status?.connected ? "Connected" : "Disconnected"}
              </StatusBadge>
            )}
            <Button
              size="small"
              variant={
                needsReconnect || !status?.connected ? "primary" : "secondary"
              }
              onClick={() => connectMutation.mutate()}
              isLoading={connectMutation.isPending}
              disabled={statusQuery.isLoading}
            >
              {needsReconnect
                ? "Reconnect"
                : status?.connected
                  ? "Connect again"
                  : "Connect"}
            </Button>
            <Button
              size="small"
              variant="secondary"
              onClick={() => disconnectMutation.mutate()}
              isLoading={disconnectMutation.isPending}
              disabled={!canDisconnect || statusQuery.isLoading}
            >
              Disconnect
            </Button>
          </div>
        </div>
      </Container>

      {statusQuery.isError ? (
        <Alert variant="error">
          {statusQuery.error instanceof Error
            ? statusQuery.error.message
            : "Unable to load QuickBooks status."}
        </Alert>
      ) : null}

      {callbackError ? <Alert variant="error">{callbackError}</Alert> : null}

      <InlineTip label={topTipLabel} variant={topTipVariant}>
        {!status?.configured
          ? `Missing backend configuration${status?.missingKeys?.length ? `: ${status.missingKeys.join(", ")}` : "."}`
          : needsReconnect
            ? `${status?.error || "Reconnect QuickBooks to restore sync."} `
            : status?.error || status?.companyError
              ? `${status?.companyError || status?.error}. `
              : status?.connected
                ? `${companyName} is connected. `
                : "Start the connection flow to link QuickBooks. "}
        {environmentLabel} environment.
      </InlineTip>

      {status?.redirectUri ? (
        <Container className="px-6 py-4">
          <div className="flex flex-col gap-2 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex min-w-0 flex-1 flex-col gap-y-1">
              <Label size="small" weight="plus">
                Redirect URI
              </Label>
              <Text size="small" className="text-ui-fg-subtle">
                Register this exact callback URL in your Intuit app.
              </Text>
              <Input readOnly value={status.redirectUri} />
            </div>
            <Button
              size="small"
              variant="secondary"
              onClick={() => void copyRedirectUri()}
            >
              Copy
            </Button>
          </div>
        </Container>
      ) : null}

      <Tabs
        defaultValue="accounts"
        orientation="vertical"
        className="flex flex-col gap-4 md:flex-row md:items-start"
      >
        <div className="shrink-0 md:w-56">
          <Tabs.List className="flex flex-row gap-2 md:flex-col md:gap-1">
            <Tabs.Trigger
              value="accounts"
              className="w-full justify-start rounded-md bg-transparent text-left"
            >
              Accounts
            </Tabs.Trigger>
            <Tabs.Trigger
              value="sync"
              className="w-full justify-start rounded-md bg-transparent text-left"
            >
              Sync Settings
            </Tabs.Trigger>
            <Tabs.Trigger
              value="company"
              className="w-full justify-start rounded-md bg-transparent text-left"
            >
              Company Info
            </Tabs.Trigger>
          </Tabs.List>
        </div>

        <Container className="flex-1 p-0 overflow-hidden">
          <div className="px-6 py-4">
            <Tabs.Content value="accounts" className="m-0">
              <div className="flex flex-col gap-6">
                <SectionHeader
                  title="Account & item mapping"
                  description="Choose QuickBooks accounts and default items for this company. Sales cannot post until required mappings are set."
                />

                {!status?.connected ? (
                  <Alert variant="warning">
                    Connect QuickBooks first to load live accounts and items.
                  </Alert>
                ) : (
                  <form
                    className="grid grid-cols-1 gap-4 md:grid-cols-2"
                    onSubmit={handleSaveAccountMappings}
                  >
                    {status.missingMappings?.length ? (
                      <Alert variant="warning" className="md:col-span-2">
                        Missing required mappings:{" "}
                        {status.missingMappings.join(", ")}.
                      </Alert>
                    ) : (
                      <Alert variant="success" className="md:col-span-2">
                        Required mappings are complete. Sales sync can post.
                      </Alert>
                    )}

                    <MappingSelect
                      label="Income account"
                      value={selectedIncomeAccountId}
                      onChange={setSelectedIncomeAccountId}
                      options={incomeAccounts}
                      placeholder="Select an income account"
                      hint={
                        status.selectedIncomeAccountName
                          ? `Currently: ${status.selectedIncomeAccountName}`
                          : undefined
                      }
                    />
                    <MappingSelect
                      label="Payments clearing account"
                      value={selectedClearingAccountId}
                      onChange={setSelectedClearingAccountId}
                      options={clearingAccountOptions}
                      placeholder="Select a clearing account"
                      hint="Sales Receipts deposit here."
                    />
                    <MappingSelect
                      label="Deposit / bank account"
                      value={selectedBankAccountId}
                      onChange={setSelectedBankAccountId}
                      options={bankAccounts}
                      placeholder="Select a bank account"
                    />
                    <MappingSelect
                      label="Undeposited funds account"
                      value={selectedUndepositedFundsAccountId}
                      onChange={setSelectedUndepositedFundsAccountId}
                      options={clearingAccountOptions}
                      placeholder="Select undeposited funds"
                      hint="Invoice payments deposit here."
                    />
                    <MappingSelect
                      label="Fees account"
                      value={selectedFeesAccountId}
                      onChange={setSelectedFeesAccountId}
                      options={expenseAccounts}
                      placeholder="Select a fees account"
                    />
                    <MappingSelect
                      label="Refunds account"
                      value={selectedRefundsAccountId}
                      onChange={setSelectedRefundsAccountId}
                      options={refundAccountOptions}
                      placeholder="Select a refunds account"
                    />
                    <MappingSelect
                      label="Adjustments account"
                      value={selectedAdjustmentsAccountId}
                      onChange={setSelectedAdjustmentsAccountId}
                      options={[
                        ...otherCurrentAssetAccounts,
                        ...expenseAccounts,
                        ...incomeAccounts,
                      ]}
                      placeholder="Select an adjustments account"
                    />
                    <MappingSelect
                      label="Shipping item"
                      value={selectedShippingItemId}
                      onChange={setSelectedShippingItemId}
                      options={itemOptions}
                      placeholder="Select a shipping item"
                    />
                    <MappingSelect
                      label="Discount item"
                      value={selectedDiscountItemId}
                      onChange={setSelectedDiscountItemId}
                      options={itemOptions}
                      placeholder="Select a discount item"
                    />
                    <MappingSelect
                      label="Default sales item"
                      value={selectedDefaultSalesItemId}
                      onChange={setSelectedDefaultSalesItemId}
                      options={itemOptions}
                      placeholder="Select a default sales item"
                      hint="Used when a line has no SKU match."
                    />
                    <MappingSelect
                      label="Default customer"
                      value={selectedDefaultCustomerId}
                      onChange={setSelectedDefaultCustomerId}
                      options={customerOptions}
                      placeholder="Select a default customer"
                      hint="Used when the order customer cannot be matched."
                    />

                    <div className="flex flex-col gap-2">
                      <Label size="small" weight="plus">
                        Import start date
                      </Label>
                      <Input
                        type="date"
                        value={selectedImportStartDate}
                        onChange={(event) =>
                          setSelectedImportStartDate(event.target.value)
                        }
                      />
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Orders before this date are ignored.
                      </Text>
                    </div>

                    <div className="flex flex-col gap-2">
                      <Label size="small" weight="plus">
                        Auto-post ready transactions
                      </Label>
                      <Select
                        value={autoPost ? "true" : "false"}
                        onValueChange={(value) => setAutoPost(value === "true")}
                      >
                        <Select.Trigger>
                          <Select.Value placeholder="Choose auto-post" />
                        </Select.Trigger>
                        <Select.Content>
                          <Select.Item value="true">
                            On — post when mappings are ready
                          </Select.Item>
                          <Select.Item value="false">
                            Off — hold in Review until confirmed
                          </Select.Item>
                        </Select.Content>
                      </Select>
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Unmapped sales stay in For review even when auto-post is
                        on.
                      </Text>
                    </div>

                    <div className="flex justify-start md:col-span-2">
                      <Button
                        type="submit"
                        size="small"
                        isLoading={saveAccountMappingsMutation.isPending}
                      >
                        Save Account Mappings
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            </Tabs.Content>

            <Tabs.Content value="sync" className="m-0">
              <div className="flex flex-col gap-6">
                <SectionHeader
                  title="Product Sync"
                  description="Choose which QuickBooks income account to use when creating product items."
                />

                {!status?.connected ? (
                  <Alert variant="warning">
                    Connect QuickBooks first to choose the product income
                    account.
                  </Alert>
                ) : (
                  <form
                    className="flex flex-col gap-4"
                    onSubmit={handleSaveSyncSettings}
                  >
                    <div className="flex max-w-md flex-col gap-2">
                      <Label size="small" weight="plus">
                        Income account
                      </Label>
                      <Select
                        value={selectedIncomeAccountId}
                        onValueChange={setSelectedIncomeAccountId}
                      >
                        <Select.Trigger>
                          <Select.Value placeholder="Select an income account" />
                        </Select.Trigger>
                        <Select.Content>
                          {incomeAccounts.map((account) => (
                            <Select.Item
                              key={account.id || account.name || ""}
                              value={account.id || ""}
                            >
                              {account.fullyQualifiedName ||
                                account.name ||
                                account.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select>
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Currently selected:{" "}
                        {status?.selectedIncomeAccountName || "Not set"}
                      </Text>
                    </div>

                    <div className="flex max-w-md flex-col gap-2">
                      <Label size="small" weight="plus">
                        Price currency
                      </Label>
                      <Select
                        value={selectedPriceCurrency}
                        onValueChange={setSelectedPriceCurrency}
                      >
                        <Select.Trigger>
                          <Select.Value placeholder="Select a currency" />
                        </Select.Trigger>
                        <Select.Content>
                          {(status?.availableCurrencies || []).map(
                            (currency) => (
                              <Select.Item
                                key={currency.code}
                                value={currency.code}
                              >
                                {currency.code.toUpperCase()}
                                {currency.isDefault ? " (store default)" : ""}
                              </Select.Item>
                            ),
                          )}
                        </Select.Content>
                      </Select>
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Variant prices in this currency are sent to QuickBooks
                        as the item sales price. Currently:{" "}
                        {status?.selectedPriceCurrency?.toUpperCase() ||
                          "USD (default)"}
                      </Text>
                    </div>

                    <div className="border-t border-ui-border-base pt-4">
                      <SectionHeader
                        title="Order Sync"
                        description="Control how order amounts and taxes are sent to QuickBooks."
                      />
                    </div>

                    <div className="flex max-w-md flex-col gap-2">
                      <Label size="small" weight="plus">
                        Order number prefix
                      </Label>
                      <Input
                        value={selectedOrderDocNumberPrefix}
                        onChange={(event) =>
                          setSelectedOrderDocNumberPrefix(event.target.value)
                        }
                        placeholder="Example: BTP-"
                        maxLength={30}
                      />
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Added before the Medusa order number sent as the
                        QuickBooks document number. Leave blank for no prefix.
                      </Text>
                    </div>

                    <div className="flex max-w-md flex-col gap-2">
                      <Label size="small" weight="plus">
                        Order amounts are
                      </Label>
                      <Select
                        value={selectedOrderTaxTreatment}
                        onValueChange={setSelectedOrderTaxTreatment}
                      >
                        <Select.Trigger>
                          <Select.Value placeholder="Select tax treatment" />
                        </Select.Trigger>
                        <Select.Content>
                          {ORDER_TAX_TREATMENTS.map((treatment) => (
                            <Select.Item
                              key={treatment.value}
                              value={treatment.value}
                            >
                              {treatment.label}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select>
                      <Text
                        size="xsmall"
                        leading="compact"
                        className="text-ui-fg-subtle"
                      >
                        Medusa order amounts are sent before tax. Exclusive
                        (recommended): QuickBooks adds tax on each line using
                        the tax code matched to the tax Medusa charged.
                        Inclusive: amounts are treated as already containing
                        tax and no tax codes are sent. Out of scope: no tax.
                      </Text>
                    </div>

                    {selectedOrderTaxTreatment === "exclusive" ? (
                      <div className="flex max-w-md flex-col gap-2">
                        <Label size="small" weight="plus">
                          Default sales tax code
                        </Label>
                        <Select
                          value={selectedOrderTaxCodeId}
                          onValueChange={setSelectedOrderTaxCodeId}
                        >
                          <Select.Trigger>
                            <Select.Value placeholder="Select a sales tax code" />
                          </Select.Trigger>
                          <Select.Content>
                            {(status?.taxCodes || [])
                              .filter((code) => code.id)
                              .map((code) => (
                                <Select.Item
                                  key={code.id || ""}
                                  value={code.id || ""}
                                >
                                  {code.name || code.id}
                                  {code.description
                                    ? ` — ${code.description}`
                                    : ""}
                                </Select.Item>
                              ))}
                          </Select.Content>
                        </Select>
                        <Text
                          size="xsmall"
                          leading="compact"
                          className="text-ui-fg-subtle"
                        >
                          Used for any Medusa tax not matched below. Leave unset
                          to block syncing orders with unmatched taxes.
                          Currently:{" "}
                          {status?.selectedOrderTaxCodeName || "Not set"}
                        </Text>
                      </div>
                    ) : null}

                    {selectedOrderTaxTreatment === "exclusive" ? (
                      <div className="flex flex-col gap-3">
                        <div className="flex flex-col gap-1">
                          <Label size="small" weight="plus">
                            Tax code matching
                          </Label>
                          <Text
                            size="xsmall"
                            leading="compact"
                            className="text-ui-fg-subtle"
                          >
                            Match every tax Medusa can charge to a QuickBooks
                            sales tax code. Each order line is sent with the
                            code matched to its tax.
                          </Text>
                        </div>

                        {medusaTaxCombinations.length === 0 ? (
                          <Text size="small" className="text-ui-fg-subtle">
                            No Medusa taxes found.
                          </Text>
                        ) : (
                          <div className="overflow-hidden rounded-lg border border-ui-border-base">
                            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] gap-4 border-b border-ui-border-base bg-ui-bg-subtle px-4 py-2">
                              <Text size="xsmall" weight="plus" className="text-ui-fg-subtle">
                                Medusa tax
                              </Text>
                              <Text size="xsmall" weight="plus" className="text-ui-fg-subtle">
                                QuickBooks tax code
                              </Text>
                            </div>
                            {medusaTaxCombinations.map((combination) => {
                              const mappedId = taxCodeMappings[combination.key] || "";
                              const suggestedId = mappedId
                                ? ""
                                : suggestQuickbooksTaxCode(
                                    combination,
                                    availableTaxCodes,
                                  );
                              const suggested = availableTaxCodes.find(
                                (code) => code.id === suggestedId,
                              );
                              const mappedMissing =
                                !!mappedId &&
                                !availableTaxCodes.some((code) => code.id === mappedId);

                              return (
                                <div
                                  key={combination.key}
                                  className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] items-start gap-4 border-b border-ui-border-base px-4 py-3 last:border-b-0"
                                >
                                  <div className="flex min-w-0 flex-col gap-0.5">
                                    <Text size="small" weight="plus">
                                      {combination.label}
                                    </Text>
                                    <Text size="xsmall" className="text-ui-fg-subtle">
                                      {TAX_COMBINATION_SOURCE_LABEL[combination.source]}
                                      {" · "}
                                      {formatPercent(combination.rate)}
                                    </Text>
                                  </div>
                                  <div className="flex min-w-0 flex-col gap-1">
                                    <Select
                                      value={mappedId || UNMAPPED_TAX_CODE}
                                      onValueChange={(value) =>
                                        setTaxCodeMappings((current) => {
                                          const next = { ...current };
                                          if (value === UNMAPPED_TAX_CODE) {
                                            delete next[combination.key];
                                          } else {
                                            next[combination.key] = value;
                                          }
                                          return next;
                                        })
                                      }
                                    >
                                      <Select.Trigger>
                                        <Select.Value placeholder="Not matched" />
                                      </Select.Trigger>
                                      <Select.Content>
                                        <Select.Item value={UNMAPPED_TAX_CODE}>
                                          Not matched (use default)
                                        </Select.Item>
                                        {mappedMissing ? (
                                          <Select.Item value={mappedId}>
                                            {savedTaxCodeMappings?.[combination.key]?.name ||
                                              mappedId}{" "}
                                            (no longer in QuickBooks)
                                          </Select.Item>
                                        ) : null}
                                        {availableTaxCodes.map((code) => (
                                          <Select.Item
                                            key={code.id || ""}
                                            value={code.id || ""}
                                          >
                                            {describeQuickbooksTaxCode(code)}
                                          </Select.Item>
                                        ))}
                                      </Select.Content>
                                    </Select>
                                    {suggested ? (
                                      <button
                                        type="button"
                                        className="self-start text-left text-ui-fg-interactive txt-compact-xsmall hover:underline"
                                        onClick={() =>
                                          setTaxCodeMappings((current) => ({
                                            ...current,
                                            [combination.key]: suggestedId,
                                          }))
                                        }
                                      >
                                        Use {describeQuickbooksTaxCode(suggested)} (same rate)
                                      </button>
                                    ) : null}
                                    {mappedMissing ? (
                                      <Text size="xsmall" className="text-ui-fg-error">
                                        This QuickBooks tax code is inactive or was deleted.
                                      </Text>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {unmappedTaxCombinations.length > 0 ? (
                          <InlineTip
                            variant={selectedOrderTaxCodeId ? "info" : "warning"}
                            label="Unmatched taxes"
                          >
                            {unmappedTaxCombinations.map((c) => c.label).join(", ")}
                            {selectedOrderTaxCodeId
                              ? " will use the default sales tax code."
                              : " have no QuickBooks tax code; orders with them will not sync until they are matched."}
                          </InlineTip>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="flex justify-start">
                      <Button
                        type="submit"
                        size="small"
                        isLoading={saveSyncSettingsMutation.isPending}
                        disabled={
                          !selectedIncomeAccountId &&
                          !selectedPriceCurrency &&
                          !selectedOrderTaxTreatment &&
                          !selectedOrderDocNumberPrefix
                        }
                      >
                        Save Sync Settings
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            </Tabs.Content>

            <Tabs.Content value="company" className="m-0">
              <div className="flex flex-col gap-6">
                <div className="flex items-start justify-between gap-4">
                  <SectionHeader
                    title="Company Info"
                    description="View and edit the connected QuickBooks company details."
                  />

                  <FocusModal
                    open={isEditorOpen}
                    onOpenChange={setIsEditorOpen}
                  >
                    <FocusModal.Trigger asChild>
                      <Button
                        size="small"
                        variant="secondary"
                        disabled={!status?.connected}
                      >
                        Edit
                      </Button>
                    </FocusModal.Trigger>

                    <FocusModal.Content>
                      <form
                        onSubmit={handleSaveCompany}
                        className="flex h-full flex-col overflow-hidden"
                      >
                        <FocusModal.Header>
                          <div className="flex items-center justify-end gap-2">
                            <FocusModal.Close asChild>
                              <Button size="small" variant="secondary">
                                Cancel
                              </Button>
                            </FocusModal.Close>
                            <Button
                              type="submit"
                              size="small"
                              isLoading={saveCompanyMutation.isPending}
                            >
                              Save
                            </Button>
                          </div>
                        </FocusModal.Header>

                        <FocusModal.Body className="flex flex-1 overflow-y-auto">
                          <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-2 py-10">
                            <div>
                              <Heading level="h1">Edit Company Info</Heading>
                              <Text
                                size="small"
                                leading="compact"
                                className="mt-1 text-ui-fg-subtle"
                              >
                                Update the company details synced from
                                QuickBooks.
                              </Text>
                            </div>

                            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                              <Field
                                label="Company name"
                                value={companyForm.CompanyName}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    CompanyName: value,
                                  }))
                                }
                              />
                              <Field
                                label="Legal name"
                                value={companyForm.LegalName}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    LegalName: value,
                                  }))
                                }
                              />
                              <Field
                                label="Company email"
                                type="email"
                                value={companyForm.CompanyEmail}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    CompanyEmail: value,
                                  }))
                                }
                              />
                              <Field
                                label="Primary phone"
                                value={companyForm.PrimaryPhone}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    PrimaryPhone: value,
                                  }))
                                }
                              />
                              <Field
                                label="Website"
                                type="url"
                                value={companyForm.Website}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    Website: value,
                                  }))
                                }
                              />
                              <Field
                                label="Customer communication email"
                                type="email"
                                value={companyForm.CustomerCommunicationEmail}
                                onChange={(value) =>
                                  setCompanyForm((current) => ({
                                    ...current,
                                    CustomerCommunicationEmail: value,
                                  }))
                                }
                              />
                            </div>

                            <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
                              <AddressEditor
                                title="Company address"
                                value={companyForm.CompanyAddr}
                                onChange={(field, value) =>
                                  updateAddressField(
                                    "CompanyAddr",
                                    field,
                                    value,
                                  )
                                }
                              />
                              <AddressEditor
                                title="Legal address"
                                value={companyForm.LegalAddr}
                                onChange={(field, value) =>
                                  updateAddressField("LegalAddr", field, value)
                                }
                              />
                              <AddressEditor
                                title="Customer communication address"
                                value={companyForm.CustomerCommunicationAddr}
                                onChange={(field, value) =>
                                  updateAddressField(
                                    "CustomerCommunicationAddr",
                                    field,
                                    value,
                                  )
                                }
                              />
                            </div>
                          </div>
                        </FocusModal.Body>
                      </form>
                    </FocusModal.Content>
                  </FocusModal>
                </div>

                {!status?.connected ? (
                  <Alert variant="warning">
                    Connect QuickBooks first to load and edit company details.
                  </Alert>
                ) : (
                  <div className="divide-y divide-ui-border-base">
                    <SummaryRow
                      label="Company name"
                      value={companyInfo?.CompanyName}
                    />
                    <SummaryRow
                      label="Legal name"
                      value={companyInfo?.LegalName}
                    />
                    <SummaryRow
                      label="Company email"
                      value={asRecord(companyInfo?.Email)?.Address}
                    />
                    <SummaryRow
                      label="Primary phone"
                      value={
                        asRecord(companyInfo?.PrimaryPhone)?.FreeFormNumber
                      }
                    />
                    <SummaryRow
                      label="Website"
                      value={asRecord(companyInfo?.WebAddr)?.URI}
                    />
                    <SummaryRow
                      label="Customer communication email"
                      value={
                        asRecord(companyInfo?.CustomerCommunicationEmailAddr)
                          ?.Address
                      }
                    />
                    <SummaryRow
                      label="Company address"
                      value={formatAddress(companyInfo?.CompanyAddr)}
                    />
                    <SummaryRow
                      label="Legal address"
                      value={formatAddress(companyInfo?.LegalAddr)}
                    />
                    <SummaryRow
                      label="Customer communication address"
                      value={formatAddress(
                        companyInfo?.CustomerCommunicationAddr,
                      )}
                    />
                  </div>
                )}
              </div>
            </Tabs.Content>

          </div>
        </Container>
      </Tabs>
    </div>
  );
};

export default QuickbooksSettingsPage;
