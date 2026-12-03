// Dev only. Fills the main store with sample masters, opening stock and
// documents in every stage (receiving, issuing, returns, warranty, counts).
// Run: pnpm db:seed:stores   Undo: pnpm db:unseed:stores
//
// Everything goes through the real services, so codes, QR tokens, numbering
// and the stock ledger follow the same rules as the app. Every row is created
// by one of two inactive "Seed data" accounts, which is how the reverse finds it.
import {
  AuditService,
  type EntityDef,
  NumberingService,
  type Policy,
  type RequestContext,
} from '@dax/platform-core';
import { PrismaService } from '@dax/platform-db';
import {
  brandEntity,
  INVENTORY_ENTITIES,
  ItemsService,
  machineModelEntity,
  machineTypeEntity,
  LocationsService,
  MainStore,
  StockPostingService,
} from '@dax/inventory-server';
import {
  CUSTOMERS as CUSTOMER_KIND,
  PARTIES_ENTITIES,
  PartiesService,
  SUPPLIERS as SUPPLIER_KIND,
} from '@dax/parties-server';
// The library doesn't export the count service, and this dev-only script is
// the one place outside it that needs to post an opening count directly.
// eslint-disable-next-line @nx/enforce-module-boundaries
import { CountsService } from '../../../libs/inventory/server/src/lib/counts/counts.service';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { makeExistingSerials } from '../../../libs/inventory/server/src/lib/receiving/serials';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { rebuildStockAge } from '../../../libs/inventory/server/src/lib/stock/stock-age';
import {
  assertLocalDatabase,
  SCRIPT_TRANSACTION_TIMEOUT_MS,
} from './seed-guard';
import { seedDocuments } from './stores-seed-documents';
import {
  BIN_LAYOUT,
  BRANDS,
  CUSTOMERS,
  ITEM_EXTRAS,
  ITEMS,
  MACHINE_MODELS,
  MACHINE_TYPES,
  SEED_USERS,
  SUPPLIERS,
  ZONES,
} from './stores-seed-data';
import { SAMPLE_PASSWORD, seedSampleUsers } from './stores-seed-users';

const ENTITIES: EntityDef[] = [...INVENTORY_ENTITIES, ...PARTIES_ENTITIES];

/** A policy that can read and write every field, for the given seed user. */
function seedPolicy(userId: string): Policy {
  const fields = new Map(
    ENTITIES.map((def) => [
      def.key,
      {
        read: new Set(Object.keys(def.fields)),
        write: new Set(
          Object.entries(def.fields)
            .filter(([, meta]) => meta.writable)
            .map(([name]) => name),
        ),
      },
    ]),
  );
  const permissions = [
    'inventory.count.view',
    'inventory.count.create',
    'inventory.count.count',
    'inventory.count.submit',
    'inventory.count.approve',
    'inventory.item.view',
    'inventory.stock.view',
    'inventory.hold.view',
    'inventory.mrn.view',
    'inventory.mrn.create',
    'inventory.aod.view',
    'inventory.aod.issue',
    'inventory.aod.approve',
  ];
  return {
    userId,
    isSuperAdmin: false,
    require2fa: false,
    departmentIds: [],
    roleIds: [],
    enabledModules: new Set(['inventory', 'parties']),
    permissions: new Map(
      permissions.map((p) => [p, { scope: 'ALL' as const, storeIds: [] }]),
    ),
    sources: new Map(),
    denied: new Set(),
    fields,
    validUntil: Number.MAX_SAFE_INTEGER,
    version: 'seed',
  };
}

/** Audit rows written by a service carry whichever seed user is acting. */
function contextFor(actor: { id: string; name: string }) {
  return { get: () => ({ actor }) } as unknown as RequestContext;
}

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url)
    throw new Error(
      'DATABASE_URL is not set. Run through pnpm db:seed:stores.',
    );
  assertLocalDatabase(url);

  const prisma = new PrismaService({
    url,
    applicationName: 'dax-seed',
    transactionTimeoutMs: SCRIPT_TRANSACTION_TIMEOUT_MS,
  });
  try {
    const already = await prisma.user.count({
      where: { id: SEED_USERS.keeper.id },
    });
    if (already > 0) {
      console.log(
        'Stores seed is already in this database. Run pnpm db:reseed:stores to wipe the stores data and load it fresh.',
      );
      return;
    }

    const keeper = seedPolicy(SEED_USERS.keeper.id);
    const approver = seedPolicy(SEED_USERS.approver.id);
    const keeperCtx = contextFor(SEED_USERS.keeper);
    const approverCtx = contextFor(SEED_USERS.approver);

    const store = new MainStore(prisma);
    const numbering = new NumberingService();
    const keeperAudit = new AuditService(prisma, keeperCtx, ENTITIES);
    const locations = new LocationsService(prisma, keeperAudit, store);
    const items = new ItemsService(prisma, keeperAudit, store);
    const parties = new PartiesService(prisma, numbering, keeperAudit);
    const engine = new StockPostingService(store, keeperCtx);
    const countsAs = (ctx: RequestContext) =>
      new CountsService(
        prisma,
        new AuditService(prisma, ctx, ENTITIES),
        numbering,
        engine,
        store,
      );

    // Inactive accounts with no password: they only label who made the data.
    console.log('Seed accounts');
    for (const u of Object.values(SEED_USERS)) {
      await prisma.user.create({
        data: { id: u.id, name: u.name, email: u.email, active: false },
      });
    }
    await locations.ensureSpecialAreas();

    // Documents use the first active department; its head approves their AODs.
    const department = await prisma.department.findFirst({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { id: true },
    });
    if (!department)
      throw new Error(
        'There is no active department. Turn one on in the admin app first.',
      );
    console.log('Sample sign-in accounts');
    const sampleUsers = await seedSampleUsers(prisma, department.id);

    // Brands and models have no "created by", so each one the seed creates gets
    // an audit "create" row from the seed user. The reverse removes only those,
    // and reuses (never deletes) any that were already here.
    console.log(
      `Brands (${BRANDS.length}) and machine models (${MACHINE_MODELS.length})`,
    );
    const brandId = new Map<string, string>();
    for (const name of BRANDS) {
      const found = await prisma.brand.findUnique({
        where: { name },
        select: { id: true },
      });
      const id =
        found?.id ??
        (await prisma.$transaction(async (tx) => {
          const row = await tx.brand.create({
            data: { name },
            select: { id: true },
          });
          await keeperAudit.record(
            {
              moduleKey: 'inventory',
              entityKey: brandEntity.key,
              entityId: row.id,
              action: 'create',
              after: { name },
            },
            tx,
          );
          return row.id;
        }));
      brandId.set(name, id);
    }
    console.log(`Machine types (${MACHINE_TYPES.length})`);
    const typeId = new Map<string, string>();
    for (const name of MACHINE_TYPES) {
      const found = await prisma.machineType.findUnique({
        where: { name },
        select: { id: true },
      });
      const id =
        found?.id ??
        (await prisma.$transaction(async (tx) => {
          const row = await tx.machineType.create({
            data: { name },
            select: { id: true },
          });
          await keeperAudit.record(
            {
              moduleKey: 'inventory',
              entityKey: machineTypeEntity.key,
              entityId: row.id,
              action: 'create',
              after: { name },
            },
            tx,
          );
          return row.id;
        }));
      typeId.set(name, id);
    }
    const modelId = new Map<string, string>();
    for (const m of MACHINE_MODELS) {
      const found = await prisma.machineModel.findUnique({
        where: { name: m.name },
        select: { id: true },
      });
      const id =
        found?.id ??
        (await prisma.$transaction(async (tx) => {
          const data = {
            name: m.name,
            brandId: brandId.get(m.brand) ?? null,
            machineTypeId: typeId.get(m.type) ?? null,
          };
          const row = await tx.machineModel.create({
            data,
            select: { id: true },
          });
          await keeperAudit.record(
            {
              moduleKey: 'inventory',
              entityKey: machineModelEntity.key,
              entityId: row.id,
              action: 'create',
              after: data,
            },
            tx,
          );
          return row.id;
        }));
      modelId.set(m.name, id);
    }

    console.log(`Zones (${ZONES.length}) and bins`);
    const zoneIds: string[] = [];
    for (const z of ZONES) {
      const zone = await locations.createZone(z);
      zoneIds.push(zone.id);
      await locations.bulkCreate(keeper, {
        zoneId: zone.id,
        kind: 'STORAGE',
        ...BIN_LAYOUT,
      });
    }
    const bins = await prisma.bin.findMany({
      where: { createdBy: SEED_USERS.keeper.id },
      select: { id: true, code: true },
    });
    const binId = new Map(bins.map((b) => [b.code, b.id]));
    const need = (map: Map<string, string>, key: string, what: string) => {
      const id = map.get(key);
      if (!id) throw new Error(`Seed data names an unknown ${what}: ${key}`);
      return id;
    };

    // Suppliers first: items name their main supplier.
    console.log(
      `Customers (${CUSTOMERS.length}) and suppliers (${SUPPLIERS.length})`,
    );
    const actor = { userId: SEED_USERS.keeper.id, policy: keeper };
    for (const c of CUSTOMERS) await parties.create(CUSTOMER_KIND, actor, c);
    const supplierId = new Map<string, string>();
    for (const s of SUPPLIERS) {
      const created = await parties.create(SUPPLIER_KIND, actor, s);
      supplierId.set(s.name, created.id);
    }

    console.log(`Items (${ITEMS.length})`);
    const itemId = new Map<string, string>();
    const itemVersion = new Map<string, number>();
    for (const it of ITEMS) {
      const extra = ITEM_EXTRAS[it.partNo];
      const created = await items.create(keeper, {
        partNo: it.partNo,
        brandId: need(brandId, it.brand, 'brand'),
        description: it.description,
        uom: it.uom,
        minQty: it.minQty,
        defaultBinId: need(binId, it.stock[0][0], 'bin'),
        machineModelIds: it.models.map((m) =>
          need(modelId, m, 'machine model'),
        ),
        supplierId: extra ? need(supplierId, extra.supplier, 'supplier') : null,
        tags: extra?.tags ?? [],
        preCostPrice: extra?.preCost ?? null,
        sellingPrice: extra?.selling ?? null,
      });
      itemId.set(`${it.brand}|${it.partNo}`, created.id);
      itemVersion.set(created.id, created.version);
    }

    // Older numbers point at what superseded them; the service builds the families.
    const superseded = ITEMS.filter((it) => it.supersededBy);
    console.log(`Superseded numbers (${superseded.length})`);
    for (const it of superseded) {
      const id = need(itemId, `${it.brand}|${it.partNo}`, 'item');
      const replacementId = need(
        itemId,
        `${it.brand}|${it.supersededBy}`,
        'superseding item',
      );
      const updated = await items.supersede(keeper, id, {
        replacementId,
        version: itemVersion.get(id) ?? 1,
      });
      itemVersion.set(id, updated.version);
    }

    // Opening stock goes through an opening count, the same way a real store
    // would load it: the keeper counts and submits, a second person approves.
    console.log('Opening count');
    const keeperCounts = countsAs(keeperCtx);
    let count = await keeperCounts.create(keeper, {
      kind: 'OPENING',
      blind: false,
      notes: 'Opening stock from the stores seed.',
      zoneIds,
      binIds: [],
    });
    let lines = 0;
    for (const it of ITEMS) {
      for (const [bin, qty] of it.stock) {
        if (Number(qty) <= 0) continue;
        count = await keeperCounts.addLine(keeper, count.id, {
          version: count.version,
          binId: need(binId, bin, 'bin'),
          itemId: need(itemId, `${it.brand}|${it.partNo}`, 'item'),
          countedQty: qty,
        });
        lines++;
      }
    }
    count = await keeperCounts.submit(keeper, count.id, count.version);
    count = await countsAs(approverCtx).approve(
      approver,
      count.id,
      count.version,
    );

    const documents = await seedDocuments({
      prisma,
      keeper,
      keeperCtx,
      entities: ENTITIES,
      store,
      engine,
    });

    // Age layers and serials for the opening stock, the way the worker's
    // one-time jobs make them on a live database.
    console.log('Stock age layers and serials for existing stock');
    const made = await prisma.$transaction(
      async (tx) => {
        await rebuildStockAge(tx);
        const serials = await makeExistingSerials(tx);
        await tx.stockAgeSettings.update({
          where: { id: 1 },
          data: { rebuiltAt: new Date() },
        });
        await tx.itemSerialSettings.update({
          where: { id: 1 },
          data: { existingDoneAt: new Date() },
        });
        return serials;
      },
      { timeout: 120_000 },
    );

    console.log('');
    console.log(
      `Done. Opening count ${count.number} posted ${lines} stock lines; ${made} serials made for stock already on the shelves.`,
    );
    console.log(
      `${ZONES.length} zones, ${bins.length} bins, ${ITEMS.length} items, ${CUSTOMERS.length} customers, ${SUPPLIERS.length} suppliers.`,
    );
    for (const line of documents) console.log(`  ${line}`);
    console.log('');
    console.log(
      `Sample sign-ins (password ${SAMPLE_PASSWORD}, local dev only):`,
    );
    for (const line of sampleUsers) console.log(`  ${line}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
