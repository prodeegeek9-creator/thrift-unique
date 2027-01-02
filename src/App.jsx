import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import RequireAuth from './components/RequireAuth.jsx';
import RequireFeature from './components/RequireFeature.jsx';
import RequireStaffRole from './components/RequireStaffRole.jsx';

import NotFound from './pages/NotFound.jsx';
import Product from './pages/public/Product.jsx';
import Store from './pages/public/Store.jsx';
import Home from './pages/public/Home.jsx';
import PayLink from './pages/public/PayLink.jsx';
import OrderStatus from './pages/public/OrderStatus.jsx';
import PlanPay from './pages/public/PlanPay.jsx';
import ConfirmReceipt from './pages/public/ConfirmReceipt.jsx';

import LogoLoader from './components/ui/LogoLoader.jsx';
import { useBotNumber } from './lib/whatsapp.js';
import { hostedStore } from './lib/storefront.js';

// The dashboard, in one piece of its own: somebody opening a store's link on a
// slow phone never downloads it, and a seller who has it can move between its
// screens without waiting for each. Add a screen to pages/seller/index.js.
const dashboard = (name) => lazy(() => import('./pages/seller/index.js').then((m) => ({ default: m[name] })));
const SellerShell = dashboard('SellerShell');
const Overview = dashboard('Overview');
const Listings = dashboard('Listings');
const ImportListings = dashboard('ImportListings');
const Submissions = dashboard('Submissions');
const Orders = dashboard('Orders');
const OrderDetail = dashboard('OrderDetail');
const Payouts = dashboard('Payouts');
const StorePage = dashboard('StorePage');
const Contacts = dashboard('Contacts');
const Disputes = dashboard('Disputes');
const Team = dashboard('Team');
const Channels = dashboard('Channels');
const Billing = dashboard('Billing');
const Settings = dashboard('Settings');
const Help = dashboard('Help');
const More = dashboard('More');
const Activity = dashboard('Activity');

// Signing in and up, and the platform's own documents: likewise.
const Login = lazy(() => import('./pages/Login.jsx'));
const Signup = lazy(() => import('./pages/Signup.jsx'));
const Welcome = lazy(() => import('./pages/Welcome.jsx'));
const Onboarding = lazy(() => import('./pages/Onboarding.jsx'));
const ConnectChannels = lazy(() => import('./pages/ConnectChannels.jsx'));
const About = lazy(() => import('./pages/legal/About.jsx'));
const Contact = lazy(() => import('./pages/legal/Contact.jsx'));
const Privacy = lazy(() => import('./pages/legal/Privacy.jsx'));
const Terms = lazy(() => import('./pages/legal/Terms.jsx'));
const Refunds = lazy(() => import('./pages/legal/Refunds.jsx'));

// Lazy: it is the only screen that pulls in Recharts, and that library is
// roughly half the bundle. It is also Business-tier, so RequireFeature renders
// the upsell instead — a Starter seller who opens /dashboard/analytics never
// downloads the chunk at all.
const Analytics = lazy(() => import('./pages/seller/Analytics.jsx'));

// Same reasoning, stronger: the platform console is a handful of screens only
// the admin team can open, so a seller never downloads them.
const AdminRoutes = lazy(() => import('./pages/admin/AdminRoutes.jsx'));

// Note the shape of the guarded routes: RequireFeature wraps the *element*,
// not the route, so the path still resolves and the URL stays put. A Starter
// seller who clicks Contacts lands on /dashboard/contacts and reads why it is
// worth having, rather than being bounced to the overview with no explanation.
// See RequireFeature.jsx.
export default function App() {
  useBotNumber();
  return (
    <Suspense fallback={<LogoLoader fullScreen label="Loading" />}>
    <Routes>
      {/* The public documents: one item, one store's own page, and the
          receipt confirmation. No marketplace — each store's page shows that
          store alone. See pages/public/Product.jsx and Store.jsx. */}
      <Route path="/p/:code" element={<Product />} />
      <Route path="/s/:slug" element={<Store />} />
      <Route path="/pay/:token" element={<PayLink />} />
      <Route path="/order/:reference" element={<OrderStatus />} />
      <Route path="/billing/pay/:ref" element={<PlanPay />} />
      <Route path="/confirm/:token" element={<ConfirmReceipt />} />

      {/* The platform's own pages, linked from the footer (SiteFooter.jsx). */}
      <Route path="/about" element={<About />} />
      <Route path="/contact" element={<Contact />} />
      <Route path="/privacy" element={<Privacy />} />
      <Route path="/terms" element={<Terms />} />
      <Route path="/refunds" element={<Refunds />} />

      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={<Signup />} />
      <Route path="/welcome" element={<Welcome />} />
      <Route path="/onboarding" element={<Onboarding />} />
      <Route path="/connect" element={<ConnectChannels />} />

      <Route
        path="/dashboard"
        element={
          <RequireAuth>
            <SellerShell />
          </RequireAuth>
        }
      >
        <Route index element={<Overview />} />
        <Route path="listings" element={<Listings />} />
        <Route path="listings/import" element={<ImportListings />} />
        <Route path="submissions" element={<Submissions />} />
        <Route path="orders" element={<Orders />} />
        <Route path="orders/:orderId" element={<OrderDetail />} />
        <Route path="payouts" element={<Payouts />} />
        <Route path="storefront" element={<StorePage />} />

        <Route
          path="contacts"
          element={
            <RequireFeature flag="contacts">
              <Contacts />
            </RequireFeature>
          }
        />
        <Route
          path="disputes"
          element={
            <RequireFeature flag="disputes">
              <Disputes />
            </RequireFeature>
          }
        />
        <Route
          path="analytics"
          element={
            <RequireFeature flag="analytics">
              <Suspense fallback={<div className="h-96 animate-pulse rounded-card bg-surface-2" />}>
                <Analytics />
              </Suspense>
            </RequireFeature>
          }
        />
        {/* Two gates, and they refuse for different reasons: the tenant's plan
            has to carry multi-staff at all, and then only an owner gets to
            change who can sign in. No plan fixes the second one. */}
        <Route
          path="team"
          element={
            <RequireFeature flag="team">
              <RequireStaffRole min="owner">
                <Team />
              </RequireStaffRole>
            </RequireFeature>
          }
        />

        <Route path="channels" element={<Channels />} />
        <Route
          path="activity"
          element={
            <RequireStaffRole min="manager">
              <Activity />
            </RequireStaffRole>
          }
        />
        <Route path="billing" element={<Billing />} />
        <Route path="settings" element={<Settings />} />
        <Route path="help" element={<Help />} />
        <Route path="more" element={<More />} />
      </Route>

      {/* The platform console: the admin team's, not a room inside a store.
          It has its own login at /admin/login and its own session (see
          lib/adminAuth.jsx), and nothing in a store's dashboard links here.
          Every route under it reads across tenants, which nothing else in the
          system may do; the actual boundary is in the Worker. */}
      <Route
        path="/admin/*"
        element={
          <Suspense fallback={<div className="min-h-dvh bg-sidebar" />}>
            <AdminRoutes />
          </Suspense>
        }
      />

      {/* On a store's own domain, the front page is the store. */}
      <Route path="/" element={hostedStore ? <Store /> : <Home />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
    </Suspense>
  );
}
