-- =============================================================================
-- Budget seed data (local dev): FAKE data only, shaped like the real YNAB
-- "Casa" budget. Idempotent: truncates app tables then re-inserts. Applied
-- after the migrations by scripts/db-init.sh, db/dev-initdb.sh and the test
-- preload. Ids are short ids (see 0001_baseline.sql) written readably.
--
-- YNAB-shaped storage: milliunits, signed transaction amounts, payee_id
-- references, goal model, first-of-month date months.
--
-- Two budgets:
--   Casa     — the full demo dataset. Tuned so 2026-06 shows the full pill
--              spectrum and Ready-to-Assign = R$25.715,00. Every account
--              balance equals the sum of its transactions: opening money is a
--              "Starting Balance" row (cash in, card debt out) and the card
--              payment on 2026-06-10 is a linked transfer (both legs).
--   Trabalho — a small second budget to exercise the Budget switcher
--              (switching must re-scope every query).
-- =============================================================================
begin;

truncate table public.subtransactions, public.scheduled_subtransactions,
               public.scheduled_transactions, public.payee_locations,
               public.transactions, public.assignments, public.month_notes,
               public.categories, public.category_groups, public.payees,
               public.accounts, public.budgets
  restart identity cascade;

-- The seed's owner: the dev user (`dev@localhost`, the identity the API uses
-- when auth is off, and the e2e run's sign-in). Plain `user`: the first real
-- sign-in on this database still becomes the admin.
insert into public.users (id, google_sub, email, name, role)
values ('devuser0001', 'dev:local', 'dev@localhost', 'Dev', 'user')
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- budgets
-- ---------------------------------------------------------------------------
insert into public.budgets (id, name, owner_user_id, currency_format) values
  ('aaaa0000001', 'Casa', 'devuser0001',
   '{"iso_code":"BRL","example_format":"123.456,78","decimal_digits":2,"decimal_separator":",","symbol_first":true,"group_separator":".","currency_symbol":"R$","display_symbol":true}'),
  ('aaaa0000002', 'Trabalho', 'devuser0001',
   '{"iso_code":"BRL","example_format":"123.456,78","decimal_digits":2,"decimal_separator":",","symbol_first":true,"group_separator":".","currency_symbol":"R$","display_symbol":true}');

insert into public.budget_members (budget_id, user_id) values
  ('aaaa0000001', 'devuser0001'), ('aaaa0000002', 'devuser0001');

-- ===========================================================================
-- Casa
-- ===========================================================================

-- groups (Credit Card Payments is YNAB-internal; order mirrors YNAB)
insert into public.category_groups (id, budget_id, name, sort_order, is_credit_card_payments, internal) values
  ('11110000002', 'aaaa0000001', 'Credit Card Payments', 0, true, true),
  ('11110000001', 'aaaa0000001', 'Mes', 1, false, false),
  ('99990000001', 'aaaa0000001', 'Recorrentes', 2, false, false),
  ('99990000002', 'aaaa0000001', 'Projetos', 3, false, false),
  ('99990000003', 'aaaa0000001', 'Outros', 4, false, false),
  ('99990000004', 'aaaa0000001', 'Yuri', 5, false, false);

-- categories (goal_target in milliunits; NEED cadence 1 = monthly, TBD = by date)
insert into public.categories
  (id, budget_id, group_id, name, sort_order, note, goal_type, goal_target, goal_cadence, goal_cadence_frequency, goal_target_date) values
  ('22220000001','aaaa0000001','11110000001','Academia',0,'Mensalidade da academia.','NEED',120000,1,1,null),
  ('22220000002','aaaa0000001','11110000001','Mercado',1,null,'NEED',1200000,1,1,null),
  ('22220000003','aaaa0000001','11110000001','Psiquiatra',2,'Consulta mensal.','TBD',800000,null,null,'2026-06-30'),
  ('22220000004','aaaa0000001','11110000001','Transporte',3,null,'NEED',300000,1,1,null),
  ('22220000005','aaaa0000001','11110000001','Diversão',4,null,null,null,null,null,null),
  ('22220000006','aaaa0000001','11110000001','Comer Fora',5,null,null,null,null,null,null),
  ('22220000007','aaaa0000001','11110000001','Farmacia',6,null,null,null,null,null,null),
  ('22220000008','aaaa0000001','11110000001','Ifood',7,null,'NEED',200000,1,1,null),
  ('22220000009','aaaa0000001','11110000001','Saude',8,null,'NEED',500000,1,1,null),
  ('22220000010','aaaa0000001','11110000001','Celular',9,null,'NEED',90000,1,1,null),
  ('22220000011','aaaa0000001','11110000002','Itau Cartão',0,'Reserva para pagar a fatura do cartão.',null,null,null,null,null),
  ('99990000101','aaaa0000001','11110000001','Mercado Livre',10,null,null,null,null,null,null),
  ('99990000102','aaaa0000001','11110000001','Comprar Online',11,null,null,null,null,null,null),
  ('99990000103','aaaa0000001','11110000001','Bebês',12,null,null,null,null,null,null),
  ('99990000104','aaaa0000001','11110000001','Coisas Para Casa',13,null,null,null,null,null,null),
  ('99990000105','aaaa0000001','11110000001','🤷‍♀️ What is this?',14,null,null,null,null,null,null),
  ('99990000106','aaaa0000001','11110000001','Gastos - Gabriele',15,null,'NEED',4000000,1,1,null),
  ('99990000107','aaaa0000001','11110000001','Gastos - Yuri',16,null,null,null,null,null,null),
  ('99990000108','aaaa0000001','11110000001','🏛️ Colchão',17,null,null,null,null,null,null),
  ('99990000201','aaaa0000001','99990000001','Plano de Saude',0,null,'NEED',2536340,1,1,null),
  ('99990000202','aaaa0000001','99990000001','Verisure',1,null,'NEED',600000,1,1,null),
  ('99990000203','aaaa0000001','99990000001','Gas',2,null,'NEED',100000,1,1,null),
  ('99990000204','aaaa0000001','99990000001','Aluguel',3,null,'NEED',2327000,1,1,null),
  ('99990000205','aaaa0000001','99990000001','Internet',4,null,'NEED',110000,1,1,null),
  ('99990000206','aaaa0000001','99990000001','Luz',5,null,'NEED',300000,1,1,null),
  ('99990000207','aaaa0000001','99990000001','Agua',6,null,'NEED',108000,1,1,null),
  ('99990000208','aaaa0000001','99990000001','IPTU',7,null,'NEED',900000,1,1,null),
  ('99990000209','aaaa0000001','99990000001','1️⃣ Seguro da Casa',8,null,null,null,null,null,null),
  ('99990000210','aaaa0000001','99990000002','Ar Condicionado',0,null,null,null,null,null,null),
  ('99990000211','aaaa0000001','99990000002','🧱 Drywal',1,null,'NEED',2000000,1,1,null),
  ('99990000212','aaaa0000001','99990000002','Servidor',2,null,null,null,null,null,null),
  ('99990000301','aaaa0000001','99990000003','Business Expenses',0,null,null,null,null,null,null),
  ('99990000302','aaaa0000001','99990000003','Presentes',1,null,null,null,null,null,null),
  ('99990000303','aaaa0000001','99990000003','Plano de Saude Out Plan',2,null,null,null,null,null,null),
  ('99990000304','aaaa0000001','99990000003','Rendimentos',3,null,null,null,null,null,null),
  ('99990000401','aaaa0000001','99990000004','1Password',0,null,null,null,null,null,null);

-- accounts (milliunits; YNAB types)
insert into public.accounts
  (id, budget_id, name, type, account_group, on_budget, cleared_balance, uncleared_balance, last_reconciled_at, sort_order) values
  ('33330000001','aaaa0000001','Itau Conta Corrente','checking',  'CASH',  true, 29420000, -55000, '2025-11-15T12:00:00Z', 0),
  ('33330000002','aaaa0000001','Itau Cartão',        'creditCard','CREDIT',true, -3353690, -100000, null,                   1);

-- payees (incl. YNAB-style transfer payees wired to accounts)
insert into public.payees (id, budget_id, name, transfer_account_id) values
  ('44440000001','aaaa0000001','Salário',            null),
  ('44440000002','aaaa0000001','Smart Fit',          null),
  ('44440000003','aaaa0000001','Pão de Açúcar',      null),
  ('44440000004','aaaa0000001','Hortifruti',         null),
  ('44440000005','aaaa0000001','Posto Shell',        null),
  ('44440000006','aaaa0000001','Restaurante Madero', null),
  ('44440000007','aaaa0000001','iFood',              null),
  ('44440000008','aaaa0000001','Vivo',               null),
  ('44440000009','aaaa0000001','Transferência PIX',  null),
  ('44440000010','aaaa0000001','Carrefour',          null),
  ('44440000011','aaaa0000001','Extra',              null),
  ('44440000012','aaaa0000001','Posto Ipiranga',     null),
  ('44440000013','aaaa0000001','Transfer : Itau Conta Corrente','33330000001'),
  ('44440000014','aaaa0000001','Transfer : Itau Cartão',        '33330000002'),
  ('44440000015','aaaa0000001','Starting Balance',  null);

update public.accounts set transfer_payee_id = '44440000013' where id = '33330000001';
update public.accounts set transfer_payee_id = '44440000014' where id = '33330000002';

-- assignments (month = first-of-month date, budgeted in milliunits)
insert into public.assignments (budget_id, month, category_id, budgeted) values
  ('aaaa0000001','2026-05-01','22220000001',120000),
  ('aaaa0000001','2026-06-01','22220000001',120000),
  ('aaaa0000001','2026-04-01','22220000002',950000),
  ('aaaa0000001','2026-05-01','22220000002',1100000),
  ('aaaa0000001','2026-06-01','22220000002',1200000),
  ('aaaa0000001','2026-04-01','22220000004',90000),
  ('aaaa0000001','2026-06-01','22220000004',100000),
  ('aaaa0000001','2026-06-01','22220000006',50000),
  ('aaaa0000001','2026-06-01','22220000007',60000),
  ('aaaa0000001','2026-04-01','22220000008',150000),
  ('aaaa0000001','2026-05-01','22220000008',180000),
  ('aaaa0000001','2026-06-01','22220000008',120000),
  ('aaaa0000001','2026-06-01','22220000009',500000),
  ('aaaa0000001','2026-06-01','22220000010',90000),
  ('aaaa0000001','2026-06-01','22220000011',2000000);

-- month notes
insert into public.month_notes (budget_id, month, note) values
  ('aaaa0000001', '2026-06-01', 'Mês com consulta no psiquiatra — lembrar de financiar.');

-- transactions (amount = signed milliunits, outflow negative; payee by id)
insert into public.transactions
  (budget_id, account_id, date, payee_id, category_id, memo, amount, cleared, approved, repeat) values
  ('aaaa0000001','33330000001','2026-06-02','44440000001', null,                                   'Pagamento mensal',     13800000,'cleared',   true, 'monthly'),
  ('aaaa0000001','33330000001','2026-06-03','44440000002','22220000001', null,                    -120000,'cleared',   true, 'monthly'),
  ('aaaa0000001','33330000002','2026-06-05','44440000003','22220000002','Compra da semana',      -450000,'cleared',   true, 'never'),
  ('aaaa0000001','33330000001','2026-06-08','44440000004','22220000002', null,                    -400000,'cleared',   true, 'never'),
  ('aaaa0000001','33330000002','2026-06-09','44440000005','22220000004','Gasolina',               -80000,'cleared',   true, 'never'),
  ('aaaa0000001','33330000002','2026-06-11','44440000006','22220000006','Jantar',                 -90000,'cleared',   true, 'never'),
  ('aaaa0000001','33330000002','2026-06-12','44440000007','22220000008', null,                    -100000,'uncleared', true, 'never'),
  ('aaaa0000001','33330000001','2026-06-10','44440000008','22220000010','Conta do celular',       -90000,'cleared',   true, 'monthly'),
  ('aaaa0000001','33330000001','2026-06-13','44440000009', null,                                   'Precisa de categoria',   -55000,'uncleared', false,'never'),
  ('aaaa0000001','33330000002','2026-05-04','44440000010','22220000002', null,                    -600000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000001','2026-05-12','44440000003','22220000002', null,                    -500000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000002','2026-05-15','44440000007','22220000008', null,                    -180000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000001','2026-05-03','44440000002','22220000001', null,                    -120000,'reconciled',true, 'monthly'),
  ('aaaa0000001','33330000001','2026-05-02','44440000001', null,                                   null,                   13800000,'reconciled',true, 'monthly'),
  ('aaaa0000001','33330000001','2026-04-10','44440000011','22220000002', null,                    -950000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000002','2026-04-14','44440000007','22220000008', null,                    -150000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000002','2026-04-18','44440000012','22220000004','Gasolina',               -90000,'reconciled',true, 'never'),
  -- opening money: Starting Balance rows dated before the first activity
  ('aaaa0000001','33330000001','2026-04-01','44440000015', null,                                   null,                   5000000,'reconciled',true, 'never'),
  ('aaaa0000001','33330000002','2026-04-01','44440000015', null,                                   null,                  -2713690,'reconciled',true, 'never');

-- card payment: a linked transfer, both legs (payee = the peer's transfer payee,
-- transfer_account_id = the peer account, transfer_transaction_id = the other leg)
insert into public.transactions
  (id, budget_id, account_id, date, payee_id, category_id, memo, amount, cleared, approved, repeat, transfer_account_id, transfer_transaction_id) values
  ('bbbb0000001','aaaa0000001','33330000001','2026-06-10','44440000014', null,'Pagamento parcial da fatura',-1000000,'cleared',true,'never','33330000002','bbbb0000002'),
  ('bbbb0000002','aaaa0000001','33330000002','2026-06-10','44440000013', null,'Pagamento parcial da fatura', 1000000,'cleared',true,'never','33330000001','bbbb0000001');

-- ===========================================================================
-- Trabalho — minimal second budget (proves switching re-scopes everything)
-- ===========================================================================

insert into public.category_groups (id, budget_id, name, sort_order, is_credit_card_payments) values
  ('11110000003', 'aaaa0000002', 'Escritório', 0, false);

insert into public.categories
  (id, budget_id, group_id, name, sort_order, note, goal_type, goal_target, goal_cadence, goal_cadence_frequency, goal_target_date) values
  ('22220000101','aaaa0000002','11110000003','Coworking',0,null,'NEED',1500000,1,1,null),
  ('22220000102','aaaa0000002','11110000003','Equipamento',1,null,null,null,null,null,null);

insert into public.accounts
  (id, budget_id, name, type, account_group, on_budget, cleared_balance, uncleared_balance, last_reconciled_at, sort_order) values
  ('33330000101','aaaa0000002','Conta PJ','checking','CASH',true, 5000000, 0, null, 0);

insert into public.payees (id, budget_id, name, transfer_account_id) values
  ('44440000101','aaaa0000002','Cliente ACME', null),
  ('44440000102','aaaa0000002','WeWork',       null),
  ('44440000103','aaaa0000002','Transfer : Conta PJ','33330000101'),
  ('44440000104','aaaa0000002','Starting Balance',  null);

update public.accounts set transfer_payee_id = '44440000103' where id = '33330000101';

insert into public.assignments (budget_id, month, category_id, budgeted) values
  ('aaaa0000002','2026-06-01','22220000101',1500000);

insert into public.transactions
  (budget_id, account_id, date, payee_id, category_id, memo, amount, cleared, approved, repeat) values
  ('aaaa0000002','33330000101','2026-05-01','44440000104', null,                                   null,                 1500000,'reconciled',true,'never'),
  ('aaaa0000002','33330000101','2026-06-01','44440000101', null,                                   'Pagamento projeto',  5000000,'cleared',true,'never'),
  ('aaaa0000002','33330000101','2026-06-05','44440000102','22220000101', null,                 -1500000,'cleared',true,'monthly');

commit;
