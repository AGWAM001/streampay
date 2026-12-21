import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";

import CashOutPanel from "./CashOutPanel";
import type { AnchorRegistryEntry } from "@/lib/offramp/types";
import type { AnchorCapability } from "@/lib/offramp/types";

const anchors: AnchorRegistryEntry[] = [
  { homeDomain: "anchor-a.example", displayName: "Anchor A", network: "testnet", enabled: true },
  { homeDomain: "anchor-b.example", displayName: "Anchor B", network: "testnet", enabled: true },
];

const capabilities: Record<string, AnchorCapability> = {
  "anchor-a.example": {
    homeDomain: "anchor-a.example",
    transferServer: "x",
    fetchedAt: 0,
    ttlMs: 1000,
    stale: false,
    assets: [{ code: "XLM", issuer: "", feeFixed: "0", feePercent: "0.01", enabled: true }],
  },
  "anchor-b.example": {
    homeDomain: "anchor-b.example",
    transferServer: "y",
    fetchedAt: 0,
    ttlMs: 1000,
    stale: false,
    assets: [{ code: "XLM", issuer: "", feeFixed: "0", feePercent: "0.06", enabled: true }],
  },
};

const meta = {
  title: "Streams/CashOutPanel",
  component: CashOutPanel,
  tags: ["autodocs"],
  args: {
    streamId: "42",
    availableAmount: "6000000000",
    assetCode: "XLM",
    anchors,
    capabilities,
    onCashOut: fn(async () => "tx-storybook-ref"),
  },
} satisfies Meta<typeof CashOutPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const HighFeeWarning: Story = {
  args: {
    anchors: [anchors[1]],
    capabilities: { "anchor-b.example": capabilities["anchor-b.example"] },
  },
};

export const NoAnchors: Story = {
  args: { anchors: [], capabilities: {} },
};
