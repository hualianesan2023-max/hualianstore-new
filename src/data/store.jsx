import React, { createContext, useContext, useReducer, useEffect, useCallback, useMemo } from 'react';
import { supabase } from './supabaseClient';
import Swal from 'sweetalert2';
import {
  insertWithUniqueIdRetry,
  adjustProductStockAtomic,
  getThaiYearMonth,
  fetchNextCustomerId,
  isUniqueConstraintError,
} from '../utils/concurrency';
import { cleanupExpiredQuotations } from '../utils/quotationCleanup';

// Round to 3 decimals (supports fractional stock like 0.5 kg without float drift)
const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;

// ======================================
// Actions
// ======================================
export const ACTIONS = {
  SET_PRODUCTS: 'SET_PRODUCTS',
  ADD_PRODUCT: 'ADD_PRODUCT',
  UPDATE_PRODUCT: 'UPDATE_PRODUCT',
  DELETE_PRODUCT: 'DELETE_PRODUCT',
  UPDATE_STOCK: 'UPDATE_STOCK',
  ADD_SALE: 'ADD_SALE',
  UPDATE_SALE: 'UPDATE_SALE',
  DELETE_SALE: 'DELETE_SALE',
  SET_SALES: 'SET_SALES',
  UPDATE_STORE_INFO: 'UPDATE_STORE_INFO',
  ADD_PROMOTION: 'ADD_PROMOTION',
  ADD_PROMO: 'ADD_PROMOTION',
  UPDATE_PROMOTION: 'UPDATE_PROMOTION',
  TOGGLE_PROMO: 'TOGGLE_PROMOTION',
  TOGGLE_PROMOTION: 'TOGGLE_PROMOTION',
  DELETE_PROMOTION: 'DELETE_PROMOTION',
  DELETE_PROMO: 'DELETE_PROMOTION',
  SET_PROMOTIONS: 'SET_PROMOTIONS',
  SET_CATEGORIES: 'SET_CATEGORIES',
  ADD_CATEGORY: 'ADD_CATEGORY',
  UPDATE_CATEGORY: 'UPDATE_CATEGORY',
  DELETE_CATEGORY: 'DELETE_CATEGORY',
  LOGIN_USER: 'LOGIN_USER',
  LOGOUT_USER: 'LOGOUT_USER',
  ADD_CUSTOMER: 'ADD_CUSTOMER',
  ADD_CUSTOMERS_BULK: 'ADD_CUSTOMERS_BULK',
  UPDATE_CUSTOMER: 'UPDATE_CUSTOMER',
  DELETE_CUSTOMER: 'DELETE_CUSTOMER',
  SET_CUSTOMERS: 'SET_CUSTOMERS',
  ADD_USER: 'ADD_USER',
  UPDATE_USER: 'UPDATE_USER',
  DELETE_USER: 'DELETE_USER',
  SET_USERS: 'SET_USERS',
  SET_QUOTATIONS: 'SET_QUOTATIONS',
  ADD_QUOTATION: 'ADD_QUOTATION',
  UPDATE_QUOTATION: 'UPDATE_QUOTATION',
  DELETE_QUOTATION: 'DELETE_QUOTATION',
  // Repair Jobs
  SET_CUSTOMER_REPAIRS: 'SET_CUSTOMER_REPAIRS',
  ADD_CUSTOMER_REPAIR: 'ADD_CUSTOMER_REPAIR',
  UPDATE_CUSTOMER_REPAIR: 'UPDATE_CUSTOMER_REPAIR',
  DELETE_CUSTOMER_REPAIR: 'DELETE_CUSTOMER_REPAIR',
  SET_SHOP_REPAIRS: 'SET_SHOP_REPAIRS',
  ADD_SHOP_REPAIR: 'ADD_SHOP_REPAIR',
  UPDATE_SHOP_REPAIR: 'UPDATE_SHOP_REPAIR',
  DELETE_SHOP_REPAIR: 'DELETE_SHOP_REPAIR',
  // Delivery Jobs
  SET_CUSTOMER_DELIVERIES: 'SET_CUSTOMER_DELIVERIES',
  ADD_CUSTOMER_DELIVERY: 'ADD_CUSTOMER_DELIVERY',
  UPDATE_CUSTOMER_DELIVERY: 'UPDATE_CUSTOMER_DELIVERY',
  DELETE_CUSTOMER_DELIVERY: 'DELETE_CUSTOMER_DELIVERY',
};

const STORAGE_KEY = 'pos_store_state';

// Deduplication Helper to guarantee distinct records in local state
function deduplicateById(array) {
  if (!Array.isArray(array)) return [];
  const seen = new Set();
  return array.filter((item) => {
    if (!item) return false;
    const id = item.id || item.code || item.name;
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// ======================================
// Load initial state (Blank Skeleton State + Persisted Session)
// ======================================
function loadInitialState() {
  let currentUser = null;
  let savedRepairs = { customerRepairs: [], shopRepairs: [], customerDeliveries: [] };
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      currentUser = parsed.currentUser || null;
      if (Array.isArray(parsed.customerRepairs)) savedRepairs.customerRepairs = deduplicateById(parsed.customerRepairs);
      if (Array.isArray(parsed.shopRepairs)) savedRepairs.shopRepairs = deduplicateById(parsed.shopRepairs);
      if (Array.isArray(parsed.customerDeliveries)) savedRepairs.customerDeliveries = deduplicateById(parsed.customerDeliveries);
    }
  } catch (err) {
    console.warn('ไม่สามารถโหลดข้อมูลเซสชันผู้ใช้ได้:', err);
  }

  return {
    products: [],
    sales: [],
    promotions: [],
    storeInfo: {
      name: 'ห้างหุ้นส่วนจำกัด หัวเหรียญ อีสาน HUALIAN ESAN LTD.,PART.',
      address: 'สำนักงานใหญ่ : 841/7 หมู่ 5 ต.หนองจะบก อ.เมืองนครราชสีมา จ.นครราชสีมา 30000',
      phone: '044-002716 , 085-4957093',
      taxId: '0303547004494',
      taxRate: 7,
    },
    categories: [],
    branches: [{ id: 'main', name: 'สำนักงานใหญ่ (นครราชสีมา)' }],
    customers: [],
    quotations: [],
    customerRepairs: savedRepairs.customerRepairs,
    shopRepairs: savedRepairs.shopRepairs,
    customerDeliveries: savedRepairs.customerDeliveries,
    currentUser,
    users: [],
  };
}

// ======================================
// Reducer (Local UI State Mutator)
// ======================================
function storeReducer(state, action) {
  switch (action.type) {
    case ACTIONS.SET_PRODUCTS:
      return { ...state, products: deduplicateById(action.payload) };

    case ACTIONS.ADD_PRODUCT: {
      const exists = state.products.some((p) => p.id === action.payload.id);
      if (exists) {
        return {
          ...state,
          products: state.products.map((p) =>
            p.id === action.payload.id ? { ...p, ...action.payload } : p
          ),
        };
      }
      return { ...state, products: [...state.products, action.payload] };
    }

    case ACTIONS.UPDATE_PRODUCT:
      return {
        ...state,
        products: state.products.map((p) =>
          p.id === action.payload.id ? { ...p, ...action.payload } : p
        ),
      };

    case ACTIONS.DELETE_PRODUCT:
      return {
        ...state,
        products: state.products.filter((p) => p.id !== action.payload),
      };

    case 'SET_STOCK':
    case ACTIONS.UPDATE_STOCK: {
      const { id, stock, delta, location, extraFields } = action.payload;
      return {
        ...state,
        products: state.products.map((p) => {
          if (p.id !== id) return p;
          let stockOffice = Number(p.stockOffice || 0);
          let stockKookkai = Number(p.stockKookkai || 0);
          let stockBig = Number(p.stockBig || 0);
          const applyChange = (cur) =>
            delta !== undefined
              ? r3(Math.max(0, cur + Number(delta || 0)))
              : r3(Math.max(0, Number(stock || 0)));
          if (location === 'โกดังกุ๊กไก่') {
            stockKookkai = applyChange(stockKookkai);
          } else if (location === 'ออฟฟิศ') {
            stockOffice = applyChange(stockOffice);
          } else {
            stockBig = applyChange(stockBig);
          }
          const totalStock = r3(stockOffice + stockKookkai + stockBig);
          const costPatch =
            extraFields && extraFields.cost_price !== undefined
              ? { costPrice: Number(extraFields.cost_price), cost: Number(extraFields.cost_price) }
              : {};
          return {
            ...p,
            stockOffice,
            stockKookkai,
            stockBig,
            stock: totalStock,
            ...costPatch,
          };
        }),
      };
    }

    case ACTIONS.SET_SALES:
      return {
        ...state,
        sales: deduplicateById(action.payload).sort(
          (a, b) => (b.date || '').localeCompare(a.date || '') || (b.id || '').localeCompare(a.id || '')
        ),
      };

    case ACTIONS.ADD_SALE: {
      const exists = state.sales.some((s) => s.id === action.payload.id);
      let newSales = state.sales;
      if (exists) {
        newSales = state.sales.map((s) => {
          if (s.id !== action.payload.id) return s;
          const mergedItems =
            Array.isArray(action.payload.items) && action.payload.items.length > 0
              ? action.payload.items
              : s.items || [];
          return { ...s, ...action.payload, items: mergedItems };
        });
      } else {
        newSales = [action.payload, ...state.sales].sort(
          (a, b) => (b.date || '').localeCompare(a.date || '') || (b.id || '').localeCompare(a.id || '')
        );
      }
      if (action.skipStockDeduct) {
        return { ...state, sales: newSales };
      }
      // Deduct sold quantities from local product stock
      const saleItems = action.payload.items || [];
      const updatedProducts = state.products.map((product) => {
        const soldItem = saleItems.find((it) => it.productId === product.id || it.id === product.id);
        if (!soldItem) return product;
        const qty = Number(soldItem.quantity || 0);
        const loc = soldItem.selectedLocation;
        let stockOffice = Number(product.stockOffice || 0);
        let stockKookkai = Number(product.stockKookkai || 0);
        let stockBig = Number(product.stockBig || 0);
        if (loc === 'โกดังกุ๊กไก่') {
          stockKookkai = r3(Math.max(0, stockKookkai - qty));
        } else if (loc === 'ออฟฟิศ') {
          stockOffice = r3(Math.max(0, stockOffice - qty));
        } else {
          stockBig = r3(Math.max(0, stockBig - qty));
        }
        return {
          ...product,
          stockOffice,
          stockKookkai,
          stockBig,
          stock: r3(stockOffice + stockKookkai + stockBig),
        };
      });
      return { ...state, sales: newSales, products: updatedProducts };
    }

    case ACTIONS.UPDATE_SALE: {
      return {
        ...state,
        sales: state.sales.map((s) => (s.id === action.payload.id ? { ...s, ...action.payload } : s))
      };
    }

    case ACTIONS.DELETE_SALE: {
      const saleId = typeof action.payload === 'object' ? action.payload.id : action.payload;
      if (action.skipStockRestore) {
        return {
          ...state,
          sales: state.sales.filter((s) => s.id !== saleId),
        };
      }
      const saleToDelete = state.sales.find((s) => s.id === saleId);
      const saleItems = (typeof action.payload === 'object' && action.payload.items) 
        ? action.payload.items 
        : (saleToDelete?.items || []);

      // Restore returned quantities to local product stock
      const updatedProducts = state.products.map((product) => {
        const returnedItem = saleItems.find((it) => (it.productId || it.id) === product.id);
        if (!returnedItem) return product;
        const qty = Number(returnedItem.quantity || 0);
        const loc = returnedItem.selectedLocation;
        let stockOffice = Number(product.stockOffice || 0);
        let stockKookkai = Number(product.stockKookkai || 0);
        let stockBig = Number(product.stockBig || 0);
        if (loc === 'โกดังกุ๊กไก่') {
          stockKookkai = r3(stockKookkai + qty);
        } else if (loc === 'ออฟฟิศ') {
          stockOffice = r3(stockOffice + qty);
        } else {
          stockBig = r3(stockBig + qty);
        }
        return {
          ...product,
          stockOffice,
          stockKookkai,
          stockBig,
          stock: r3(stockOffice + stockKookkai + stockBig),
        };
      });

      return {
        ...state,
        sales: state.sales.filter((s) => s.id !== saleId),
        products: updatedProducts
      };
    }

    case ACTIONS.UPDATE_STORE_INFO:
      return { ...state, storeInfo: { ...state.storeInfo, ...action.payload } };

    case ACTIONS.SET_PROMOTIONS:
      return { ...state, promotions: deduplicateById(action.payload) };

    case ACTIONS.ADD_PROMOTION:
    case 'ADD_PROMO': {
      const exists = state.promotions.some((p) => p.id === action.payload.id || p.code === action.payload.code);
      if (exists) {
        return {
          ...state,
          promotions: state.promotions.map((p) =>
            (p.id === action.payload.id || p.code === action.payload.code) ? { ...p, ...action.payload } : p
          ),
        };
      }
      return { ...state, promotions: [...state.promotions, action.payload] };
    }

    case ACTIONS.UPDATE_PROMOTION:
      return {
        ...state,
        promotions: state.promotions.map((p) =>
          p.id === action.payload.id ? { ...p, ...action.payload } : p
        ),
      };

    case 'TOGGLE_PROMOTION':
    case 'TOGGLE_PROMO': {
      const targetId = typeof action.payload === 'object' ? action.payload.id : action.payload;
      return {
        ...state,
        promotions: state.promotions.map((p) =>
          p.id === targetId ? { ...p, active: typeof action.payload === 'object' && action.payload.active !== undefined ? action.payload.active : !p.active } : p
        ),
      };
    }

    case ACTIONS.DELETE_PROMOTION:
    case 'DELETE_PROMO': {
      const targetId = typeof action.payload === 'object' ? action.payload.id : action.payload;
      return {
        ...state,
        promotions: state.promotions.filter((p) => p.id !== targetId),
      };
    }

    case ACTIONS.SET_CATEGORIES:
      return { ...state, categories: deduplicateById(action.payload) };

    case ACTIONS.ADD_CATEGORY: {
      const exists = state.categories.some((c) => c.id === action.payload.id || c.name === action.payload.name);
      if (exists) {
        return {
          ...state,
          categories: state.categories.map((c) =>
            (c.id === action.payload.id || c.name === action.payload.name) ? { ...c, ...action.payload } : c
          ),
        };
      }
      return { ...state, categories: [...state.categories, action.payload] };
    }

    case ACTIONS.UPDATE_CATEGORY:
      return {
        ...state,
        categories: state.categories.map((c) =>
          (c.id === action.payload.id || c.name === action.payload.id) ? { ...c, ...action.payload } : c
        ),
      };

    case ACTIONS.DELETE_CATEGORY:
      return {
        ...state,
        categories: state.categories.filter((c) => c.id !== action.payload && c.name !== action.payload),
      };

    case ACTIONS.LOGIN_USER:
      return { ...state, currentUser: action.payload };

    case ACTIONS.LOGOUT_USER:
      return { ...state, currentUser: null };

    case ACTIONS.SET_CUSTOMERS:
      return { ...state, customers: deduplicateById(action.payload) };

    case ACTIONS.ADD_CUSTOMER:
      {
        const c = action.payload;
        const nameLower = (c.name || '').toLowerCase();
        const cleanTax = (c.taxId || '').replace(/-/g, '').trim();
        const isComp = nameLower.includes('บริษัท') || 
                       nameLower.includes('บจก') || 
                       nameLower.includes('หจก') || 
                       nameLower.includes('ห้างหุ้นส่วน') || 
                       nameLower.includes('จำกัด') || 
                       nameLower.includes('co.,ltd') || 
                       nameLower.includes('corp') ||
                       (cleanTax.length === 13 && cleanTax !== '-');
        const customerWithFields = {
          ...c,
          phone: c.phone || '-',
          address: c.address || '-',
          taxId: c.taxId || '-',
          type: isComp ? 'company' : 'general'
        };
        const exists = state.customers.some((cust) => cust.id === customerWithFields.id);
        if (exists) {
          return {
            ...state,
            customers: state.customers.map((cust) =>
              cust.id === customerWithFields.id ? { ...cust, ...customerWithFields } : cust
            ),
          };
        }
        return {
          ...state,
          customers: [...state.customers, customerWithFields].sort((a, b) =>
            String(a.id || '').localeCompare(String(b.id || ''))
          ),
        };
      }

    case ACTIONS.ADD_CUSTOMERS_BULK:
      {
        const newCustomers = action.payload || [];
        const existingMap = new Map((state.customers || []).map(c => [c.id, c]));
        newCustomers.forEach(c => {
          const nameLower = (c.name || '').toLowerCase();
          const cleanTax = (c.taxId || '').replace(/-/g, '').trim();
          const isComp = nameLower.includes('บริษัท') || 
                         nameLower.includes('บจก') || 
                         nameLower.includes('หจก') || 
                         nameLower.includes('ห้างหุ้นส่วน') || 
                         nameLower.includes('จำกัด') || 
                         nameLower.includes('co.,ltd') || 
                         nameLower.includes('corp') ||
                         (cleanTax.length === 13 && cleanTax !== '-');
          const customerWithFields = {
            ...c,
            phone: c.phone || '-',
            address: c.address || '-',
            taxId: c.taxId || '-',
            type: isComp ? 'company' : 'general'
          };
          existingMap.set(c.id, customerWithFields);
        });
        return {
          ...state,
          customers: Array.from(existingMap.values()).sort((a, b) =>
            String(a.id || '').localeCompare(String(b.id || ''))
          ),
        };
      }

    case ACTIONS.UPDATE_CUSTOMER:
      {
        const c = action.payload;
        const nameLower = (c.name || '').toLowerCase();
        const cleanTax = (c.taxId || '').replace(/-/g, '').trim();
        const isComp = nameLower.includes('บริษัท') || 
                       nameLower.includes('บจก') || 
                       nameLower.includes('หจก') || 
                       nameLower.includes('ห้างหุ้นส่วน') || 
                       nameLower.includes('จำกัด') || 
                       nameLower.includes('co.,ltd') || 
                       nameLower.includes('corp') ||
                       (cleanTax.length === 13 && cleanTax !== '-');
        const customerWithFields = {
          ...c,
          phone: c.phone || '-',
          address: c.address || '-',
          taxId: c.taxId || '-',
          type: isComp ? 'company' : 'general'
        };
        return {
          ...state,
          customers: state.customers.map((existing) =>
            existing.id === c.id ? { ...existing, ...customerWithFields } : existing
          ),
        };
      }

    case ACTIONS.DELETE_CUSTOMER:
      return {
        ...state,
        customers: state.customers.filter((c) => c.id !== action.payload),
      };

    case ACTIONS.SET_USERS:
      return { ...state, users: deduplicateById(action.payload) };

    case ACTIONS.ADD_USER: {
      const exists = state.users.some((u) => u.id === action.payload.id || u.username === action.payload.username);
      if (exists) {
        return {
          ...state,
          users: state.users.map((u) =>
            (u.id === action.payload.id || u.username === action.payload.username) ? { ...u, ...action.payload } : u
          ),
        };
      }
      return { ...state, users: [...state.users, action.payload] };
    }

    case ACTIONS.UPDATE_USER:
      return {
        ...state,
        users: state.users.map((u) =>
          u.id === action.payload.id ? { ...u, ...action.payload } : u
        ),
      };

    case ACTIONS.DELETE_USER:
      return {
        ...state,
        users: state.users.filter((u) => u.id !== action.payload),
      };

    case ACTIONS.SET_QUOTATIONS:
      return {
        ...state,
        quotations: deduplicateById(action.payload).sort(
          (a, b) => (b.date || '').localeCompare(a.date || '') || (b.id || '').localeCompare(a.id || '')
        ),
      };

    case ACTIONS.ADD_QUOTATION: {
      const exists = state.quotations.some((q) => q.id === action.payload.id);
      if (exists) {
        return {
          ...state,
          quotations: state.quotations.map((q) => {
            if (q.id !== action.payload.id) return q;
            const mergedItems =
              Array.isArray(action.payload.items) && action.payload.items.length > 0
                ? action.payload.items
                : q.items || [];
            return { ...q, ...action.payload, items: mergedItems };
          }),
        };
      }
      return {
        ...state,
        quotations: [action.payload, ...state.quotations].sort(
          (a, b) => (b.date || '').localeCompare(a.date || '') || (b.id || '').localeCompare(a.id || '')
        ),
      };
    }

    case ACTIONS.UPDATE_QUOTATION:
      return {
        ...state,
        quotations: state.quotations.map((q) =>
          q.id === action.payload.id ? { ...q, ...action.payload } : q
        ),
      };

    case ACTIONS.DELETE_QUOTATION:
      return {
        ...state,
        quotations: state.quotations.filter((q) => q.id !== action.payload),
      };

    // ── Customer Repairs ──
    case ACTIONS.SET_CUSTOMER_REPAIRS:
      return { ...state, customerRepairs: deduplicateById(action.payload) };
    case ACTIONS.ADD_CUSTOMER_REPAIR: {
      const exists = state.customerRepairs.some((r) => r.id === action.payload.id);
      if (exists) {
        return {
          ...state,
          customerRepairs: state.customerRepairs.map((r) =>
            r.id === action.payload.id ? { ...r, ...action.payload } : r
          ),
        };
      }
      return { ...state, customerRepairs: [action.payload, ...state.customerRepairs] };
    }
    case ACTIONS.UPDATE_CUSTOMER_REPAIR:
      return {
        ...state,
        customerRepairs: state.customerRepairs.map((r) =>
          r.id === action.payload.id ? { ...r, ...action.payload } : r
        ),
      };
    case ACTIONS.DELETE_CUSTOMER_REPAIR:
      return { ...state, customerRepairs: state.customerRepairs.filter((r) => r.id !== action.payload) };

    // ── Shop Repairs ──
    case ACTIONS.SET_SHOP_REPAIRS:
      return { ...state, shopRepairs: deduplicateById(action.payload) };
    case ACTIONS.ADD_SHOP_REPAIR: {
      const exists = state.shopRepairs.some((r) => r.id === action.payload.id);
      if (exists) {
        return {
          ...state,
          shopRepairs: state.shopRepairs.map((r) =>
            r.id === action.payload.id ? { ...r, ...action.payload } : r
          ),
        };
      }
      return { ...state, shopRepairs: [action.payload, ...state.shopRepairs] };
    }
    case ACTIONS.UPDATE_SHOP_REPAIR:
      return {
        ...state,
        shopRepairs: state.shopRepairs.map((r) =>
          r.id === action.payload.id ? { ...r, ...action.payload } : r
        ),
      };
    case ACTIONS.DELETE_SHOP_REPAIR:
      return { ...state, shopRepairs: state.shopRepairs.filter((r) => r.id !== action.payload) };

    // ── Customer Deliveries (ส่งเครื่องลูกค้า) ──
    case ACTIONS.SET_CUSTOMER_DELIVERIES:
      return { ...state, customerDeliveries: deduplicateById(action.payload) };
    case ACTIONS.ADD_CUSTOMER_DELIVERY: {
      const exists = state.customerDeliveries.some((r) => r.id === action.payload.id);
      if (exists) {
        return {
          ...state,
          customerDeliveries: state.customerDeliveries.map((r) =>
            r.id === action.payload.id ? { ...r, ...action.payload } : r
          ),
        };
      }
      return { ...state, customerDeliveries: [action.payload, ...state.customerDeliveries] };
    }
    case ACTIONS.UPDATE_CUSTOMER_DELIVERY:
      return {
        ...state,
        customerDeliveries: state.customerDeliveries.map((r) =>
          r.id === action.payload.id ? { ...r, ...action.payload } : r
        ),
      };
    case ACTIONS.DELETE_CUSTOMER_DELIVERY:
      return { ...state, customerDeliveries: state.customerDeliveries.filter((r) => r.id !== action.payload) };

    default:
      return state;
  }
}

// ======================================
// Context
// ======================================
const StoreContext = createContext(null);

// ======================================
// Unified API Fetcher (Supports Local Express, Vercel, Netlify, or Google Apps Script)
// ======================================
const API_BASE_URL = window.GOOGLE_SCRIPT_URL || import.meta.env.VITE_API_BASE_URL || '';

async function fetchApi(subpath, method = 'GET', payload = null) {
  const isGoogleAppsScript = API_BASE_URL.indexOf('script.google.com') !== -1;
  // If no base URL is defined, default to relative '/api/...' path
  let url = API_BASE_URL ? `${API_BASE_URL}/${subpath}` : `/${subpath}`;
  let fetchOptions = { method: 'GET' };

  if (method !== 'GET') {
    if (isGoogleAppsScript) {
      // Google Apps Script doesn't support PUT/DELETE or CORS preflight OPTIONS requests.
      // We route it to POST, use 'text/plain' Content-Type to make it a "simple request",
      // and append a `_method` parameter in the URL.
      url = `${url}?_method=${method}`;
      fetchOptions = {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: payload ? JSON.stringify(payload) : ''
      };
    } else {
      // Standard Express/Node.js Serverless route
      fetchOptions = {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: payload ? JSON.stringify(payload) : ''
      };
    }
  }

  return fetch(url, fetchOptions);
}

// Helper to fetch ALL customers from Supabase using chunked pagination (>1,000 rows support)
export async function fetchAllCustomersFromDB() {
  const PAGE_SIZE = 1000;
  let all = [];
  let from = 0;
  let hasMore = true;

  while (hasMore) {
    try {
      const { data, error } = await supabase
        .from('customers')
        .select('*')
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) {
        console.warn('[Customers] Fetch page error:', error);
        return from > 0 ? null : all;
      }
      if (data && data.length > 0) {
        all.push(...data);
        if (data.length < PAGE_SIZE) {
          hasMore = false;
        } else {
          from += PAGE_SIZE;
        }
      } else {
        hasMore = false;
      }
    } catch (e) {
      console.warn('[Customers] Exception fetching customers page:', e);
      return from > 0 ? null : all;
    }
  }
  return all;
}

// ======================================
// Provider (API Connection Manager)
// ======================================
export function StoreProvider({ children }) {
  const [state, dispatch] = useReducer(storeReducer, null, loadInitialState);

  // Load and refresh all database data
  const refreshData = useCallback(async () => {
    try {
      // 1. Fetch products
      const { data: dbProducts, error: prodErr } = await supabase
        .from('products')
        .select('*')
        .order('id', { ascending: true })
        .range(0, 9999);
      if (prodErr) throw prodErr;

      // 2. Fetch categories
      const { data: dbCategories, error: catErr } = await supabase
        .from('categories')
        .select('*')
        .order('name', { ascending: true });
      if (catErr) throw catErr;

      // 3. Fetch ALL customers (paginated chunk fetch to guarantee >1000 records are all retrieved)
      const dbCustomers = await fetchAllCustomersFromDB();

      // 4. Fetch promotions
      const { data: dbPromotions, error: promoErr } = await supabase
        .from('promotions')
        .select('*')
        .order('id', { ascending: true });
      if (promoErr) throw promoErr;

      // 5. Fetch store_info
      const { data: dbStoreInfo, error: storeErr } = await supabase
        .from('store_info')
        .select('*')
        .eq('id', 'main')
        .maybeSingle();
      if (storeErr) throw storeErr;

      // 6. Fetch sales
      const { data: dbSales, error: salesErr } = await supabase
        .from('sales')
        .select('*')
        .order('date', { ascending: false })
        .range(0, 4999);
      if (salesErr) throw salesErr;

      // 7. Fetch sale_items
      const { data: dbSaleItems, error: itemsErr } = await supabase
        .from('sale_items')
        .select('*')
        .range(0, 9999);
      if (itemsErr) throw itemsErr;

      // 8. Fetch quotations
      const { data: dbQuotations, error: quotErr } = await supabase
        .from('quotations')
        .select('*')
        .order('date', { ascending: false })
        .range(0, 4999);
      if (quotErr) throw quotErr;

      // 9. Fetch quotation_items
      const { data: dbQuotationItems, error: quotItemsErr } = await supabase
        .from('quotation_items')
        .select('*')
        .range(0, 9999);
      if (quotItemsErr) throw quotItemsErr;

      // Map products (Snake Case -> Camel Case)
      const mappedProducts = (dbProducts || []).map(row => ({
        id: row.id,
        barcode: row.barcode,
        name: row.name,
        category: row.category_id,
        costPrice: Number(row.cost_price || 0),
        branchPrice: Number(row.branch_price || 0),
        sellPrice: Number(row.sell_price || 0),
        stockOffice: Number(row.stock_office || 0),
        stockKookkai: Number(row.stock_kookkai || 0),
        stockBig: Number(row.stock_big || 0),
        stock: Number(row.stock_office || 0) + Number(row.stock_kookkai || 0) + Number(row.stock_big || 0),
        minStock: Number(row.min_stock || 10),
        image: row.image || '📦',
        unit: row.unit || 'เครื่อง',
        isPopular: !!row.is_popular
      }));

      // Map customers (Fallback to mock customers if database is empty or fails)
      let rawCustomers = dbCustomers || [];
      if (rawCustomers.length === 0) {
        const mockCustomers = [
          {
            id: 'XL-00001',
            name: 'บริษัท ทีเค แพ็ค จำกัด',
            phone: '0833748061',
            address: '981/89-90 ถนนบางขุนเทียน-ชายทะเล แขวงแสมดำ เขตบางขุนเทียน กรุงเทพมหานคร 10150',
            tax_id: '0105554116298'
          },
          {
            id: 'XL-00002',
            name: 'สมชาย ดีเลิศ',
            phone: '081-234-5678',
            address: '123/45 ถ.พหลโยธิน แขวงสามเสนใน เขตพญาไท กรุงเทพฯ 10400',
            tax_id: '1234567890123'
          },
          {
            id: 'XL-00003',
            name: 'บริษัท หัวเหรียญ จำกัด (สำนักงานใหญ่)',
            phone: '044-002716',
            address: '841/7 หมู่ 5 ต.หนองจะบก อ.เมืองนครราชสีมา จ.นครราชสีมา 30000',
            tax_id: '0303547004494'
          }
        ];
        console.log('Seeding default mock customers to Supabase database...', mockCustomers.length);
        for (const c of mockCustomers) {
          await supabase.from('customers').insert({
            id: c.id,
            name: c.name,
            phone: c.phone,
            address: c.address,
            tax_id: c.tax_id
          });
        }
        rawCustomers = mockCustomers;
      }

      const mappedCustomers = rawCustomers.map(row => {
        const nameLower = (row.name || '').toLowerCase();
        const cleanTax = (row.tax_id || '').replace(/-/g, '').trim();
        const isComp = nameLower.includes('บริษัท') || 
                       nameLower.includes('บจก') || 
                       nameLower.includes('หจก') || 
                       nameLower.includes('ห้างหุ้นส่วน') || 
                       nameLower.includes('จำกัด') || 
                       nameLower.includes('co.,ltd') || 
                       nameLower.includes('corp') ||
                       (cleanTax.length === 13 && cleanTax !== '-');
        return {
          id: row.id,
          name: row.name,
          phone: row.phone || '-',
          address: row.address || '-',
          taxId: row.tax_id || '-',
          type: isComp ? 'company' : 'general'
        };
      });

      // Map promotions
      const mappedPromotions = (dbPromotions || []).map(row => ({
        id: row.id,
        code: row.code,
        name: row.name,
        type: row.type,
        value: Number(row.value || 0),
        minPurchase: Number(row.min_purchase || 0),
        active: !!row.active
      }));

      // Group items by sale_id
      const itemsBySaleId = (dbSaleItems || []).reduce((acc, item) => {
        if (!acc[item.sale_id]) acc[item.sale_id] = [];
        acc[item.sale_id].push({
          id: item.product_id,
          productId: item.product_id,
          name: item.product_name,
          sellPrice: Number(item.sell_price || 0),
          costPrice: Number(item.cost_price || 0),
          quantity: Number(item.quantity || 0),
          selectedLocation: item.selected_location
        });
        return acc;
      }, {});

      // Map sales
      const mappedSales = (dbSales || []).map(sale => ({
        id: sale.id,
        date: sale.date,
        customer: sale.customer_id ? {
          id: sale.customer_id,
          name: sale.customer_name,
          phone: sale.customer_phone,
          address: sale.customer_address,
          taxId: sale.customer_tax_id
        } : {
          name: sale.customer_name,
          phone: sale.customer_phone,
          address: sale.customer_address,
          taxId: sale.customer_tax_id
        },
        employee: sale.salesperson,
        paymentMethod: sale.payment_method,
        discountCode: sale.discount_code,
        discountAmount: Number(sale.discount_amount || 0),
        subtotal: Number(sale.subtotal || 0),
        tax: Number(sale.tax || 0),
        shippingCost: Number(sale.shipping_cost || 0),
        total: Number(sale.total || 0),
        cashReceived: Number(sale.cash_received || 0),
        change: Number(sale.change || 0),
        applyVat: !!sale.apply_vat,
        isVatInclusive: !!sale.is_vat_inclusive,
        items: itemsBySaleId[sale.id] || []
      }));

      // Map storeInfo
      const mappedStoreInfo = dbStoreInfo ? {
        name: dbStoreInfo.name,
        address: dbStoreInfo.address,
        phone: dbStoreInfo.phone,
        taxId: dbStoreInfo.tax_id,
        taxRate: Number(dbStoreInfo.tax_rate || 7)
      } : {};

      // Group quotation items by quotation_id
      const itemsByQuotationId = (dbQuotationItems || []).reduce((acc, item) => {
        if (!acc[item.quotation_id]) acc[item.quotation_id] = [];
        acc[item.quotation_id].push({
          productId: item.product_id,
          name: item.product_name,
          quantity: Number(item.quantity || 1),
          sellPrice: Number(item.sell_price || 0),
          unit: item.unit || 'เครื่อง'
        });
        return acc;
      }, {});

      // Map quotations
      const mappedQuotations = (dbQuotations || []).map(q => ({
        id: q.id,
        date: q.date,
        customerType: q.customer_type || 'general',
        customerId: q.customer_id,
        customerName: q.customer_name,
        customerPhone: q.customer_phone || '',
        customerAddress: q.customer_address || '',
        customerTaxId: q.customer_tax_id || '',
        companyBranch: q.company_branch || 'สำนักงานใหญ่',
        validityDays: q.validity_days || '30 วัน',
        deliveryDays: q.delivery_days || '7 วัน',
        paymentTerms: q.payment_terms || 'โอนเงินเข้าบัญชี',
        salesperson: q.salesperson || '',
        discountAmount: Number(q.discount_amount || 0),
        shippingCost: Number(q.shipping_cost || 0),
        installationCost: Number(q.installation_cost || 0),
        vatType: q.vat_type || 'inclusive',
        subtotal: Number(q.subtotal || 0),
        tax: Number(q.tax || 0),
        total: Number(q.total || 0),
        items: itemsByQuotationId[q.id] || []
      }));

      // --- MIGRATION: localStorage quotations to Supabase ---
      let finalQuotations = mappedQuotations;
      const localQuotationsSaved = localStorage.getItem('pos_quotations');
      if (localQuotationsSaved) {
        try {
          const parsedLocal = JSON.parse(localQuotationsSaved);
          if (parsedLocal && parsedLocal.length > 0) {
            console.log('Migrating localStorage quotations to Supabase...', parsedLocal.length);
            for (const q of parsedLocal) {
              if (!finalQuotations.some(dbQ => dbQ.id === q.id)) {
                const { error: insErr } = await supabase.from('quotations').insert({
                  id: q.id,
                  date: q.date,
                  customer_type: q.customerType || 'general',
                  customer_id: q.customerId || null,
                  customer_name: q.customerName,
                  customer_phone: q.customerPhone || null,
                  customer_address: q.customerAddress || null,
                  customer_tax_id: q.customerTaxId || null,
                  company_branch: q.companyBranch || null,
                  validity_days: q.validityDays || null,
                  delivery_days: q.deliveryDays || null,
                  payment_terms: q.paymentTerms || null,
                  salesperson: q.salesperson || null,
                  discount_amount: Number(q.discountAmount || 0),
                  shipping_cost: Number(q.shippingCost || 0),
                  installation_cost: Number(q.installationCost || 0),
                  vat_type: q.vatType || 'inclusive',
                  subtotal: Number(q.subtotal || 0),
                  tax: Number(q.tax || 0),
                  total: Number(q.total || 0)
                });

                if (!insErr) {
                  for (const item of q.items || []) {
                    await supabase.from('quotation_items').insert({
                      quotation_id: q.id,
                      product_id: item.productId,
                      product_name: item.name,
                      quantity: Number(item.quantity || 1),
                      sell_price: Number(item.sellPrice || 0),
                      unit: item.unit || 'เครื่อง'
                    });
                  }
                  finalQuotations = [q, ...finalQuotations];
                }
              }
            }
            localStorage.removeItem('pos_quotations');
            console.log('Migration of quotations completed successfully.');
          }
        } catch (migErr) {
          console.warn('Migration of local quotations failed:', migErr);
        }
      }

      // Dispatch results to local state store
      dispatch({ type: ACTIONS.SET_PRODUCTS, payload: mappedProducts });
      dispatch({ type: ACTIONS.SET_CATEGORIES, payload: dbCategories || [] });
      dispatch({ type: ACTIONS.SET_CUSTOMERS, payload: mappedCustomers });
      dispatch({ type: ACTIONS.SET_PROMOTIONS, payload: mappedPromotions });
      dispatch({ type: ACTIONS.UPDATE_STORE_INFO, payload: mappedStoreInfo });
      dispatch({ type: ACTIONS.SET_SALES, payload: mappedSales });
      dispatch({ type: ACTIONS.SET_QUOTATIONS, payload: finalQuotations });

      // Fetch customer_repairs safely
      try {
        const { data: dbCustomerRepairs, error: repErr } = await supabase
          .from('customer_repairs')
          .select('*')
          .order('id', { ascending: false })
          .range(0, 9999);
        if (!repErr && Array.isArray(dbCustomerRepairs)) {
          const mappedCustomerRepairs = dbCustomerRepairs.map(r => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            locationUrl: r.location_url || '',
            appointmentDate: r.appointment_date || '',
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          }));
          dispatch({ type: ACTIONS.SET_CUSTOMER_REPAIRS, payload: mappedCustomerRepairs });
        } else if (repErr) {
          console.warn('Supabase customer_repairs fetch note:', repErr.message);
        }
      } catch (repairErr) {
        console.warn('Could not fetch customer_repairs:', repairErr.message);
      }

      // Fetch shop_repairs safely
      try {
        const { data: dbShopRepairs, error: shopErr } = await supabase
          .from('shop_repairs')
          .select('*')
          .order('id', { ascending: false })
          .range(0, 9999);
        if (!shopErr && Array.isArray(dbShopRepairs)) {
          const mappedShopRepairs = dbShopRepairs.map(r => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          }));
          dispatch({ type: ACTIONS.SET_SHOP_REPAIRS, payload: mappedShopRepairs });
        } else if (shopErr) {
          console.warn('Supabase shop_repairs fetch note:', shopErr.message);
        }
      } catch (repairErr) {
        console.warn('Could not fetch shop_repairs:', repairErr.message);
      }

      // Fetch customer_deliveries safely
      try {
        const { data: dbCustomerDeliveries, error: delivErr } = await supabase
          .from('customer_deliveries')
          .select('*')
          .order('id', { ascending: false })
          .range(0, 9999);
        if (!delivErr && Array.isArray(dbCustomerDeliveries)) {
          const mappedCustomerDeliveries = dbCustomerDeliveries.map(r => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            locationUrl: r.location_url || '',
            appointmentDate: r.appointment_date || '',
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          }));
          dispatch({ type: ACTIONS.SET_CUSTOMER_DELIVERIES, payload: mappedCustomerDeliveries });
        } else if (delivErr) {
          console.warn('Supabase customer_deliveries fetch note:', delivErr.message);
        }
      } catch (delivErr) {
        console.warn('Could not fetch customer_deliveries:', delivErr.message);
      }

    } catch (err) {
      console.error('Failed to sync data directly with Supabase database:', err.message);
    }
  }, []);

  // Sync state to local storage for backup offline persistence
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        currentUser: state.currentUser,
        customerRepairs: state.customerRepairs,
        shopRepairs: state.shopRepairs,
        customerDeliveries: state.customerDeliveries
      }));
    } catch (err) {
      console.warn('ไม่สามารถบันทึกเซสชันลง localStorage ได้:', err);
    }
  }, [state.currentUser, state.customerRepairs, state.shopRepairs, state.customerDeliveries]);

  // Lightweight sync for all numbered documents across 7-8 terminals (works even if Supabase Realtime is not enabled)
  const refreshSales = useCallback(async () => {
    try {
      const [
        { data: dbSales, error: salesErr },
        { data: dbSaleItems, error: itemsErr },
        { data: dbQuotations, error: quotErr },
        { data: dbQuotationItems, error: quotItemsErr },
        dbCustomers,
        { data: dbCustomerRepairs, error: repErr },
        { data: dbShopRepairs, error: shopErr },
        { data: dbCustomerDeliveries, error: delivErr },
      ] = await Promise.all([
        supabase.from('sales').select('*').order('date', { ascending: false }).range(0, 4999),
        supabase.from('sale_items').select('*').range(0, 9999),
        supabase.from('quotations').select('*').order('date', { ascending: false }).range(0, 4999),
        supabase.from('quotation_items').select('*').range(0, 9999),
        fetchAllCustomersFromDB(),
        supabase.from('customer_repairs').select('*').order('id', { ascending: false }).range(0, 9999),
        supabase.from('shop_repairs').select('*').order('id', { ascending: false }).range(0, 9999),
        supabase.from('customer_deliveries').select('*').order('id', { ascending: false }).range(0, 9999),
      ]);

      if (!salesErr && !itemsErr && Array.isArray(dbSales)) {
        const itemsBySaleId = (dbSaleItems || []).reduce((acc, item) => {
          if (!acc[item.sale_id]) acc[item.sale_id] = [];
          acc[item.sale_id].push({
            id: item.product_id,
            productId: item.product_id,
            name: item.product_name,
            sellPrice: Number(item.sell_price || 0),
            costPrice: Number(item.cost_price || 0),
            quantity: Number(item.quantity || 0),
            selectedLocation: item.selected_location,
          });
          return acc;
        }, {});

        const mappedSales = dbSales.map((sale) => ({
          id: sale.id,
          date: sale.date,
          customer: sale.customer_id
            ? {
                id: sale.customer_id,
                name: sale.customer_name,
                phone: sale.customer_phone,
                address: sale.customer_address,
                taxId: sale.customer_tax_id,
              }
            : {
                name: sale.customer_name,
                phone: sale.customer_phone,
                address: sale.customer_address,
                taxId: sale.customer_tax_id,
              },
          employee: sale.salesperson,
          paymentMethod: sale.payment_method,
          discountCode: sale.discount_code,
          discountAmount: Number(sale.discount_amount || 0),
          subtotal: Number(sale.subtotal || 0),
          tax: Number(sale.tax || 0),
          shippingCost: Number(sale.shipping_cost || 0),
          total: Number(sale.total || 0),
          cashReceived: Number(sale.cash_received || 0),
          change: Number(sale.change || 0),
          applyVat: !!sale.apply_vat,
          isVatInclusive: !!sale.is_vat_inclusive,
          items: itemsBySaleId[sale.id] || [],
        }));

        dispatch({ type: ACTIONS.SET_SALES, payload: mappedSales });
      }

      if (!quotErr && !quotItemsErr && Array.isArray(dbQuotations)) {
        const itemsByQuotationId = (dbQuotationItems || []).reduce((acc, item) => {
          if (!acc[item.quotation_id]) acc[item.quotation_id] = [];
          acc[item.quotation_id].push({
            productId: item.product_id,
            name: item.product_name,
            quantity: Number(item.quantity || 1),
            sellPrice: Number(item.sell_price || 0),
            unit: item.unit || 'เครื่อง',
          });
          return acc;
        }, {});

        const mappedQuotations = dbQuotations.map((q) => ({
          id: q.id,
          date: q.date,
          customerType: q.customer_type || 'general',
          customerId: q.customer_id,
          customerName: q.customer_name,
          customerPhone: q.customer_phone || '',
          customerAddress: q.customer_address || '',
          customerTaxId: q.customer_tax_id || '',
          companyBranch: q.company_branch || 'สำนักงานใหญ่',
          validityDays: q.validity_days || '30 วัน',
          deliveryDays: q.delivery_days || '7 วัน',
          paymentTerms: q.payment_terms || 'โอนเงินเข้าบัญชี',
          salesperson: q.salesperson || '',
          discountAmount: Number(q.discount_amount || 0),
          shippingCost: Number(q.shipping_cost || 0),
          installationCost: Number(q.installation_cost || 0),
          vatType: q.vat_type || 'inclusive',
          subtotal: Number(q.subtotal || 0),
          tax: Number(q.tax || 0),
          total: Number(q.total || 0),
          items: itemsByQuotationId[q.id] || [],
        }));

        dispatch({ type: ACTIONS.SET_QUOTATIONS, payload: mappedQuotations });
      }

      if (Array.isArray(dbCustomers) && dbCustomers.length > 0) {
        const mappedCustomers = dbCustomers.map((row) => {
          const nameLower = (row.name || '').toLowerCase();
          const cleanTax = (row.tax_id || '').replace(/-/g, '').trim();
          const isComp =
            nameLower.includes('บริษัท') ||
            nameLower.includes('บจก') ||
            nameLower.includes('หจก') ||
            nameLower.includes('ห้างหุ้นส่วน') ||
            nameLower.includes('จำกัด') ||
            nameLower.includes('co.,ltd') ||
            nameLower.includes('corp') ||
            (cleanTax.length === 13 && cleanTax !== '-');
          return {
            id: row.id,
            name: row.name,
            phone: row.phone || '-',
            address: row.address || '-',
            taxId: row.tax_id || '-',
            type: isComp ? 'company' : 'general',
          };
        });
        dispatch({ type: ACTIONS.SET_CUSTOMERS, payload: mappedCustomers });
      }

      if (!repErr && Array.isArray(dbCustomerRepairs)) {
        dispatch({
          type: ACTIONS.SET_CUSTOMER_REPAIRS,
          payload: dbCustomerRepairs.map((r) => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            locationUrl: r.location_url || '',
            appointmentDate: r.appointment_date || '',
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          })),
        });
      }

      if (!shopErr && Array.isArray(dbShopRepairs)) {
        dispatch({
          type: ACTIONS.SET_SHOP_REPAIRS,
          payload: dbShopRepairs.map((r) => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          })),
        });
      }

      if (!delivErr && Array.isArray(dbCustomerDeliveries)) {
        dispatch({
          type: ACTIONS.SET_CUSTOMER_DELIVERIES,
          payload: dbCustomerDeliveries.map((r) => ({
            id: r.id,
            date: r.date,
            customerName: r.customer_name,
            customerPhone: r.customer_phone || '',
            customerAddress: r.customer_address || '',
            province: r.province || null,
            locationUrl: r.location_url || '',
            appointmentDate: r.appointment_date || '',
            machineModel: r.machine_model,
            symptoms: r.symptoms || '',
            technician: r.technician || '',
            status: r.status || 'รอนัดวัน',
            estimatedCost: r.estimated_cost,
            actualCost: r.actual_cost,
            notes: r.notes || '',
          })),
        });
      }

      if (Array.isArray(dbCustomers) && dbCustomers.length > 0) {
        const mappedCustomers = dbCustomers.map((row) => {
          const nameLower = (row.name || '').toLowerCase();
          const cleanTax = (row.tax_id || '').replace(/-/g, '').trim();
          const isComp =
            nameLower.includes('บริษัท') ||
            nameLower.includes('บจก') ||
            nameLower.includes('หจก') ||
            nameLower.includes('ห้างหุ้นส่วน') ||
            nameLower.includes('จำกัด') ||
            nameLower.includes('co.,ltd') ||
            nameLower.includes('corp') ||
            (cleanTax.length === 13 && cleanTax !== '-');
          return {
            id: row.id,
            name: row.name,
            phone: row.phone || '-',
            address: row.address || '-',
            taxId: row.tax_id || '-',
            type: isComp ? 'company' : 'general',
          };
        });
        dispatch({ type: ACTIONS.SET_CUSTOMERS, payload: mappedCustomers });
      }
    } catch (err) {
      console.warn('refreshSales warning:', err);
    }
  }, []);

  // Load all initial database records on mount & keep sales synced across machines
  useEffect(() => {
    // Auto-cleanup expired quotations (>30 days / 1 month) on startup
    cleanupExpiredQuotations({ maxAgeDays: 30 }).catch((err) =>
      console.warn('[AutoCleanup] startup warning:', err)
    );

    refreshData();

    const handleFocus = () => {
      refreshSales();
      cleanupExpiredQuotations({ maxAgeDays: 30 }).catch(console.warn);
    };
    window.addEventListener('focus', handleFocus);
    const intervalId = setInterval(() => {
      refreshSales();
      cleanupExpiredQuotations({ maxAgeDays: 30 }).catch(console.warn);
    }, 20000);

    return () => {
      window.removeEventListener('focus', handleFocus);
      clearInterval(intervalId);
    };
  }, [refreshData, refreshSales]);

  // Realtime subscription for Supabase tables
  useEffect(() => {
    if (!supabase || typeof supabase.channel !== 'function') return;

    const channel = supabase
      .channel('store_realtime_changes')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'products' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.ADD_PRODUCT,
              payload: {
                id: row.id,
                barcode: row.barcode,
                name: row.name,
                category: row.category_id,
                costPrice: Number(row.cost_price || 0),
                branchPrice: Number(row.branch_price || 0),
                sellPrice: Number(row.sell_price || 0),
                price: Number(row.sell_price || 0),
                cost: Number(row.cost_price || 0),
                stockOffice: Number(row.stock_office || 0),
                stockKookkai: Number(row.stock_kookkai || 0),
                stockBig: Number(row.stock_big || 0),
                stock: Number(row.stock_office || 0) + Number(row.stock_kookkai || 0) + Number(row.stock_big || 0),
                minStock: Number(row.min_stock || 10),
                image: row.image || '📦',
                unit: row.unit || 'เครื่อง',
                isPopular: !!row.is_popular
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_PRODUCT,
              payload: {
                id: row.id,
                barcode: row.barcode,
                name: row.name,
                category: row.category_id,
                costPrice: Number(row.cost_price || 0),
                branchPrice: Number(row.branch_price || 0),
                sellPrice: Number(row.sell_price || 0),
                price: Number(row.sell_price || 0),
                cost: Number(row.cost_price || 0),
                stockOffice: Number(row.stock_office || 0),
                stockKookkai: Number(row.stock_kookkai || 0),
                stockBig: Number(row.stock_big || 0),
                stock: Number(row.stock_office || 0) + Number(row.stock_kookkai || 0) + Number(row.stock_big || 0),
                minStock: Number(row.min_stock || 10),
                image: row.image || '📦',
                unit: row.unit || 'เครื่อง',
                isPopular: !!row.is_popular
              }
            });
          } else if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_PRODUCT, payload: payload.old.id });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'customer_repairs' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.ADD_CUSTOMER_REPAIR,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                locationUrl: r.location_url || '',
                appointmentDate: r.appointment_date || '',
                machineModel: r.machine_model,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_CUSTOMER_REPAIR,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                locationUrl: r.location_url || '',
                appointmentDate: r.appointment_date || '',
                machineModel: r.machine_model,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_CUSTOMER_REPAIR, payload: payload.old.id });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'shop_repairs' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.ADD_SHOP_REPAIR,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                machineModel: r.machine_model,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_SHOP_REPAIR,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                machineModel: r.machine_model || r.machineModel,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_SHOP_REPAIR, payload: payload.old.id });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'customer_deliveries' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.ADD_CUSTOMER_DELIVERY,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                locationUrl: r.location_url || '',
                appointmentDate: r.appointment_date || '',
                machineModel: r.machine_model,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const r = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_CUSTOMER_DELIVERY,
              payload: {
                id: r.id,
                date: r.date,
                customerName: r.customer_name,
                customerPhone: r.customer_phone || '',
                customerAddress: r.customer_address || '',
                province: r.province || null,
                locationUrl: r.location_url || '',
                appointmentDate: r.appointment_date || '',
                machineModel: r.machine_model,
                symptoms: r.symptoms || '',
                technician: r.technician || '',
                status: r.status || 'รอนัดวัน',
                estimatedCost: r.estimated_cost,
                actualCost: r.actual_cost,
                notes: r.notes || '',
              }
            });
          } else if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_CUSTOMER_DELIVERY, payload: payload.old.id });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'customers' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.ADD_CUSTOMER,
              payload: {
                id: row.id,
                name: row.name,
                phone: row.phone || '-',
                address: row.address || '-',
                taxId: row.tax_id || '-',
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_CUSTOMER,
              payload: {
                id: row.id,
                name: row.name,
                phone: row.phone || '-',
                address: row.address || '-',
                taxId: row.tax_id || '-',
              }
            });
          } else if (payload.eventType === 'DELETE') {
            const delId = payload.old?.id || payload.old?.ID;
            if (delId) {
              dispatch({ type: ACTIONS.DELETE_CUSTOMER, payload: delId });
            }
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'promotions' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.ADD_PROMOTION,
              payload: {
                id: row.id,
                code: row.code,
                name: row.name,
                type: row.type,
                value: Number(row.value || 0),
                minPurchase: Number(row.min_purchase || 0),
                active: !!row.active
              }
            });
          } else if (payload.eventType === 'UPDATE') {
            const row = payload.new;
            dispatch({
              type: ACTIONS.UPDATE_PROMOTION,
              payload: {
                id: row.id,
                code: row.code,
                name: row.name,
                type: row.type,
                value: Number(row.value || 0),
                minPurchase: Number(row.min_purchase || 0),
                active: !!row.active
              }
            });
          } else if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_PROMOTION, payload: payload.old.id });
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'store_info' },
        (payload) => {
          if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
            const row = payload.new;
            if (row && row.id === 'main') {
              dispatch({
                type: ACTIONS.UPDATE_STORE_INFO,
                payload: {
                  name: row.name,
                  address: row.address,
                  phone: row.phone,
                  taxId: row.tax_id,
                  taxRate: Number(row.tax_rate || 7)
                }
              });
            }
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'sales' },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_SALE, payload: payload.old.id, skipStockRestore: true });
          } else if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            try {
              const saleRow = payload.new;
              // Brief delay on INSERT so sale_items rows from the other terminal finish inserting
              if (payload.eventType === 'INSERT') {
                await new Promise((r) => setTimeout(r, 300));
              }
              const { data: dbItems } = await supabase
                .from('sale_items')
                .select('*')
                .eq('sale_id', saleRow.id);
              const mappedItems = (dbItems || []).map((item) => ({
                id: item.product_id,
                productId: item.product_id,
                name: item.product_name,
                sellPrice: Number(item.sell_price || 0),
                costPrice: Number(item.cost_price || 0),
                quantity: Number(item.quantity || 0),
                selectedLocation: item.selected_location,
              }));
              const saleObj = {
                id: saleRow.id,
                date: saleRow.date,
                customer: saleRow.customer_id
                  ? {
                      id: saleRow.customer_id,
                      name: saleRow.customer_name,
                      phone: saleRow.customer_phone,
                      address: saleRow.customer_address,
                      taxId: saleRow.customer_tax_id,
                    }
                  : {
                      name: saleRow.customer_name,
                      phone: saleRow.customer_phone,
                      address: saleRow.customer_address,
                      taxId: saleRow.customer_tax_id,
                    },
                employee: saleRow.salesperson,
                paymentMethod: saleRow.payment_method,
                discountCode: saleRow.discount_code,
                discountAmount: Number(saleRow.discount_amount || 0),
                subtotal: Number(saleRow.subtotal || 0),
                tax: Number(saleRow.tax || 0),
                shippingCost: Number(saleRow.shipping_cost || 0),
                total: Number(saleRow.total || 0),
                cashReceived: Number(saleRow.cash_received || 0),
                change: Number(saleRow.change || 0),
                applyVat: !!saleRow.apply_vat,
                isVatInclusive: !!saleRow.is_vat_inclusive,
                items: mappedItems,
              };
              if (payload.eventType === 'INSERT') {
                dispatch({ type: ACTIONS.ADD_SALE, payload: saleObj, skipStockDeduct: true });
              } else {
                dispatch({ type: ACTIONS.UPDATE_SALE, payload: saleObj });
              }
            } catch (err) {
              console.error('Realtime sales sync error:', err);
            }
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'quotations' },
        async (payload) => {
          if (payload.eventType === 'DELETE') {
            dispatch({ type: ACTIONS.DELETE_QUOTATION, payload: payload.old.id });
          } else if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            try {
              if (payload.eventType === 'INSERT') {
                await new Promise((r) => setTimeout(r, 300));
              }
              const { data: dbItems } = await supabase
                .from('quotation_items')
                .select('*')
                .eq('quotation_id', payload.new.id);
              const mappedItems = (dbItems || []).map((it) => ({
                productId: it.product_id,
                name: it.product_name,
                quantity: Number(it.quantity || 1),
                sellPrice: Number(it.sell_price || 0),
                unit: it.unit || 'เครื่อง'
              }));
              const quotObj = {
                id: payload.new.id,
                date: payload.new.date,
                customerType: payload.new.customer_type || 'general',
                customerId: payload.new.customer_id || null,
                customerName: payload.new.customer_name,
                customerPhone: payload.new.customer_phone || null,
                customerAddress: payload.new.customer_address || null,
                customerTaxId: payload.new.customer_tax_id || null,
                companyBranch: payload.new.company_branch || null,
                validityDays: payload.new.validity_days || '30 วัน',
                deliveryDays: payload.new.delivery_days || '7 วัน',
                paymentTerms: payload.new.payment_terms || 'โอนเงินเข้าบัญชี',
                salesperson: payload.new.salesperson || null,
                discountAmount: Number(payload.new.discount_amount || 0),
                shippingCost: Number(payload.new.shipping_cost || 0),
                installationCost: Number(payload.new.installation_cost || 0),
                vatType: payload.new.vat_type || 'inclusive',
                subtotal: Number(payload.new.subtotal || 0),
                tax: Number(payload.new.tax || 0),
                total: Number(payload.new.total || 0),
                items: mappedItems
              };
              if (payload.eventType === 'INSERT') {
                dispatch({ type: ACTIONS.ADD_QUOTATION, payload: quotObj });
              } else {
                dispatch({ type: ACTIONS.UPDATE_QUOTATION, payload: quotObj });
              }
            } catch (err) {
              console.error('Realtime quotation sync error:', err);
            }
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  // ─── ASYNC ACTION MIDDLEWARE (Intercepts dispatch and updates database) ───
  const asyncDispatch = useCallback(async (action) => {
    try {
      let success = true;

      // 1. Update local React UI state immediately ONLY for non-ID-allocated actions.
      // All ID-allocated ADD_* actions dispatch AFTER Supabase confirms the true unique ID,
      // preventing ghost records on error and preventing DELETE_* from ever wiping another terminal's colliding record.
      const DEFERRED_ADD_ACTIONS = new Set([
        ACTIONS.ADD_PRODUCT,
        ACTIONS.ADD_SALE,
        ACTIONS.ADD_CUSTOMER,
        ACTIONS.ADD_QUOTATION,
        ACTIONS.ADD_CUSTOMER_REPAIR,
        ACTIONS.ADD_SHOP_REPAIR,
        ACTIONS.ADD_CUSTOMER_DELIVERY,
      ]);
      if (!DEFERRED_ADD_ACTIONS.has(action.type)) {
        dispatch(action);
      }

      // 2. Persist to Supabase Database
      if (action.type === ACTIONS.ADD_PRODUCT) {
        const p = action.payload;
        const prefixMatch = String(p.id || '').match(/^([A-Za-z]+-)(\d+)$/);
        if (prefixMatch) {
          const { success: insOk, id: finalId, error } = await insertWithUniqueIdRetry({
            table: 'products',
            prefix: prefixMatch[1].toUpperCase(),
            pad: Math.max(3, prefixMatch[2].length),
            column: 'id',
            initialId: p.id,
            buildRow: (candidateId) => ({
              id: candidateId,
              barcode: candidateId,
              name: p.name,
              category_id: p.category,
              cost_price: Number(p.costPrice || 0),
              branch_price: Number(p.branchPrice || p.sellPrice || 0),
              sell_price: Number(p.sellPrice || 0),
              stock_office: Number(p.stockOffice || 0),
              stock_kookkai: Number(p.stockKookkai || 0),
              stock_big: Number(p.stockBig || 0),
              min_stock: Number(p.minStock || 10),
              image: p.image || '📦',
              unit: p.unit || 'เครื่อง',
              is_popular: !!p.isPopular,
            }),
          });
          success = insOk;
          if (insOk && finalId) {
            p.id = finalId;
            p.barcode = finalId;
            dispatch({ type: ACTIONS.ADD_PRODUCT, payload: { ...p, id: finalId, barcode: finalId } });
          }
          if (error) console.error('Add product error:', error);
        } else {
          const { error } = await supabase.from('products').insert({
            id: p.id,
            barcode: p.barcode || p.id,
            name: p.name,
            category_id: p.category,
            cost_price: Number(p.costPrice || 0),
            branch_price: Number(p.branchPrice || p.sellPrice || 0),
            sell_price: Number(p.sellPrice || 0),
            stock_office: Number(p.stockOffice || 0),
            stock_kookkai: Number(p.stockKookkai || 0),
            stock_big: Number(p.stockBig || 0),
            min_stock: Number(p.minStock || 10),
            image: p.image || '📦',
            unit: p.unit || 'เครื่อง',
            is_popular: !!p.isPopular
          });
          success = !error;
          if (!error) {
            dispatch({ type: ACTIONS.ADD_PRODUCT, payload: p });
          } else {
            console.error('Add product error:', error);
          }
        }
      } 
      else if (action.type === ACTIONS.UPDATE_PRODUCT) {
        const p = action.payload;
        const { error } = await supabase.from('products').update({
          barcode: p.barcode || p.id,
          name: p.name,
          category_id: p.category,
          cost_price: Number(p.costPrice || 0),
          branch_price: Number(p.branchPrice || p.sellPrice || 0),
          sell_price: Number(p.sellPrice || 0),
          stock_office: Number(p.stockOffice || 0),
          stock_kookkai: Number(p.stockKookkai || 0),
          stock_big: Number(p.stockBig || 0),
          min_stock: Number(p.minStock || 10),
          image: p.image || '📦',
          unit: p.unit || 'เครื่อง',
          is_popular: !!p.isPopular
        }).eq('id', p.id);
        success = !error;
        if (error) console.error('Update product error:', error);
      } 
      else if (action.type === ACTIONS.DELETE_PRODUCT) {
        const { error } = await supabase.from('products').delete().eq('id', action.payload);
        success = !error;
        if (error) console.error('Delete product error:', error);
      } 
      else if (action.type === 'SET_STOCK' || action.type === ACTIONS.UPDATE_STOCK) {
        const { id, stock, delta, location, extraFields } = action.payload;
        if (delta !== undefined) {
          const { success: casOk, error } = await adjustProductStockAtomic({
            productId: id,
            location,
            delta: Number(delta),
            extraFields: extraFields || {},
          });
          success = casOk;
          if (error) console.error('Atomic update stock error:', error);
        } else {
          let updateFields = { ...(extraFields || {}) };
          if (location === 'โกดังกุ๊กไก่') {
            updateFields.stock_kookkai = r3(Number(stock || 0));
          } else if (location === 'ออฟฟิศ') {
            updateFields.stock_office = r3(Number(stock || 0));
          } else {
            updateFields.stock_big = r3(Number(stock || 0));
          }
          const { error } = await supabase.from('products').update(updateFields).eq('id', id);
          success = !error;
          if (error) console.error('Update stock error:', error);
        }
      }
      else if (action.type === ACTIONS.ADD_SALE) {
        const s = action.payload;
        const originalSaleId = s.id;
        const customerId = s.customer?.id || null;
        const customerName = s.customer?.name || 'ลูกค้าทั่วไป';
        const customerPhone = s.customer?.phone || '-';
        const customerAddress = s.customer?.address || '-';
        const customerTaxId = s.customer?.taxId || '-';
        const { yymm } = getThaiYearMonth(s.date);
        const salePrefix = `IV${yymm}-`;

        // 1. Insert into sales with automatic collision retry across 7-8 terminals
        const {
          success: saleInsOk,
          id: finalSaleId,
          error: saleErr,
        } = await insertWithUniqueIdRetry({
          table: 'sales',
          prefix: salePrefix,
          pad: 3,
          column: 'id',
          initialId: s.id,
          buildRow: (candidateId) => ({
            id: candidateId,
            date: s.date || new Date().toISOString(),
            customer_id: customerId,
            customer_name: customerName,
            customer_phone: customerPhone,
            customer_address: customerAddress,
            customer_tax_id: customerTaxId,
            salesperson: s.employee || 'หน้าร้าน',
            payment_method: s.paymentMethod,
            discount_code: s.discountCode || null,
            discount_amount: Number(s.discountAmount || 0),
            subtotal: Number(s.subtotal),
            tax: Number(s.tax || 0),
            shipping_cost: Number(s.shippingCost || 0),
            total: Number(s.total),
            cash_received: Number(s.cashReceived || 0),
            change: Number(s.change || 0),
            apply_vat: !!s.applyVat,
            is_vat_inclusive: !!s.isVatInclusive,
          }),
        });

        if (!saleInsOk || saleErr) {
          console.error('Insert sale error:', saleErr);
          Swal.fire({
            title: 'บันทึกบิลไม่สำเร็จ',
            text: 'ไม่สามารถบันทึกข้อมูลบิลลงฐานข้อมูลได้ กรุณาลองใหม่อีกครั้ง: ' + (saleErr?.message || JSON.stringify(saleErr)),
            icon: 'error',
            confirmButtonText: 'ตกลง',
          });
          success = false;
        } else {
          // Mutate s.id to the guaranteed unique ID from Supabase & update local state once
          s.id = finalSaleId;
          dispatch({ type: ACTIONS.ADD_SALE, payload: { ...s, id: finalSaleId } });

          // 2. Deduct stock atomically via Compare-And-Swap + batch-insert sale_items
          for (const item of s.items) {
            const loc = item.selectedLocation;
            const qty = Number(item.quantity);

            if (item.productId) {
              const { success: stockOk, error: updateStockErr } = await adjustProductStockAtomic({
                productId: item.productId,
                location: loc,
                delta: -qty,
              });
              if (!stockOk || updateStockErr) {
                console.error('Atomic deduct stock error:', updateStockErr);
              }
            }
          }

          if (Array.isArray(s.items) && s.items.length > 0) {
            const saleItemsPayload = s.items.map((item) => ({
              sale_id: finalSaleId,
              product_id: item.productId,
              product_name: item.name,
              quantity: Number(item.quantity),
              cost_price: Number(item.costPrice || 0),
              sell_price: Number(item.sellPrice || 0),
              selected_location: item.selectedLocation,
            }));
            const { error: batchErr } = await supabase.from('sale_items').insert(saleItemsPayload);
            if (batchErr) {
              console.error('Insert sale items batch error:', batchErr);
            }
          }

          // 3. Re-sync sales from Supabase so any bills created concurrently by other terminals appear immediately
          refreshSales();
        }
      } 
      else if (action.type === ACTIONS.UPDATE_SALE) {
        const s = action.payload;
        const customerName = s.customer?.name || s.customerName || 'ลูกค้าทั่วไป';
        const customerPhone = s.customer?.phone || s.customerPhone || '-';
        const customerAddress = s.customer?.address || s.customerAddress || '-';
        const customerTaxId = s.customer?.taxId || s.customerTaxId || '-';

        const { error } = await supabase.from('sales').update({
          customer_name: customerName,
          customer_phone: customerPhone,
          customer_address: customerAddress,
          customer_tax_id: customerTaxId,
          salesperson: s.employee || s.salesperson || 'หน้าร้าน',
          payment_method: s.paymentMethod || 'cash',
          discount_code: s.discountCode || null,
          discount_amount: Number(s.discountAmount || 0),
          shipping_cost: Number(s.shippingCost || 0),
          subtotal: Number(s.subtotal),
          tax: Number(s.tax || 0),
          total: Number(s.total),
          cash_received: Number(s.cashReceived || 0),
          change: Number(s.change || 0),
          apply_vat: s.applyVat !== undefined ? !!s.applyVat : true,
          is_vat_inclusive: s.isVatInclusive !== undefined ? !!s.isVatInclusive : true
        }).eq('id', s.id);

        if (!error && Array.isArray(s.items) && s.items.length > 0) {
          try {
            await supabase.from('sale_items').delete().eq('sale_id', s.id);
            const itemsToInsert = s.items.map((it) => ({
              sale_id: s.id,
              product_id: it.productId || it.id || null,
              product_name: it.name || it.productName || '',
              quantity: Number(it.quantity || 1),
              cost_price: Number(it.costPrice || 0),
              sell_price: Number(it.sellPrice ?? it.price ?? 0),
              selected_location: it.selectedLocation || 'หน้าร้าน',
            }));
            const { error: insErr } = await supabase.from('sale_items').insert(itemsToInsert);
            if (insErr) {
              console.warn('Insert sale_items on update warning:', insErr);
            }
          } catch (itemErr) {
            console.error('Error updating sale_items:', itemErr);
          }
        }

        success = !error;
        if (error) {
          console.error('Update sale error:', error);
          Swal.fire({
            title: 'แก้ไขใบเสร็จไม่สำเร็จ',
            text: error.message || JSON.stringify(error),
            icon: 'error'
          });
        }
      }
      else if (action.type === ACTIONS.DELETE_SALE) {
        const saleId = typeof action.payload === 'object' ? action.payload.id : action.payload;

        // 1. Get items to restore stock
        let itemsToRestore = (typeof action.payload === 'object' && action.payload.items) ? action.payload.items : [];
        if (!itemsToRestore || itemsToRestore.length === 0) {
          const { data: dbItems } = await supabase.from('sale_items').select('*').eq('sale_id', saleId);
          itemsToRestore = (dbItems || []).map(it => ({
            productId: it.product_id,
            quantity: it.quantity,
            selectedLocation: it.selected_location
          }));
        }

        // 2. Restore stock atomically in Supabase for each item
        for (const item of itemsToRestore) {
          const prodId = item.productId || item.id;
          const qty = Number(item.quantity || 0);
          const loc = item.selectedLocation || item.location;

          if (prodId && qty > 0) {
            const { error: stockErr } = await adjustProductStockAtomic({
              productId: prodId,
              location: loc,
              delta: +qty,
            });
            if (stockErr) console.error('Restore stock error:', stockErr);
          }
        }

        // 3. Delete sale_items from Supabase
        await supabase.from('sale_items').delete().eq('sale_id', saleId);

        // 4. Delete sale from Supabase
        const { error: delErr } = await supabase.from('sales').delete().eq('id', saleId);
        success = !delErr;
        if (delErr) {
          console.error('Delete sale error:', delErr);
          Swal.fire({
            title: 'ลบใบเสร็จไม่สำเร็จ',
            text: delErr.message || JSON.stringify(delErr),
            icon: 'error'
          });
        }
      }
      else if (action.type === ACTIONS.ADD_CUSTOMER) {
        const c = action.payload;
        const {
          success: custOk,
          id: finalCustId,
          error,
        } = await insertWithUniqueIdRetry({
          table: 'customers',
          prefix: 'XL-',
          pad: 5,
          column: 'id',
          initialId: c.id,
          customNextIdFn: ({ triedIds }) => fetchNextCustomerId({ triedIds }),
          buildRow: (candidateId) => ({
            id: candidateId,
            name: c.name,
            phone: c.phone || '',
            address: c.address || '',
            tax_id: c.taxId || '',
          }),
        });
        success = custOk;
        if (custOk && finalCustId) {
          c.id = finalCustId;
          dispatch({ type: ACTIONS.ADD_CUSTOMER, payload: { ...c, id: finalCustId } });
        }
        if (error) {
          console.error('Add customer error:', error);
          Swal.fire({
            title: 'เกิดข้อผิดพลาดในการเพิ่มลูกค้า',
            text: 'กรุณาตรวจสอบว่าข้อมูล (เช่น เบอร์โทร หรือ เลขประจำตัวผู้เสียภาษี) ยาวเกินไปหรือไม่: ' + (error.message || JSON.stringify(error)),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      } 
      else if (action.type === ACTIONS.ADD_CUSTOMERS_BULK) {
        const list = action.payload || [];
        if (list.length > 0) {
          const chunkSize = 50;
          for (let i = 0; i < list.length; i += chunkSize) {
            const rawSlice = list.slice(i, i + chunkSize);
            const chunk = rawSlice.map(c => ({
              id: c.id,
              name: c.name,
              phone: c.phone || '',
              address: c.address || '',
              tax_id: c.taxId || ''
            }));
            const { error } = await supabase.from('customers').insert(chunk);
            if (error) {
              if (isUniqueConstraintError(error)) {
                // Concurrent collision during bulk import: insert row-by-row using gap-filling retry
                for (const item of rawSlice) {
                  const { success: rowOk, id: assignedId } = await insertWithUniqueIdRetry({
                    table: 'customers',
                    prefix: 'XL-',
                    pad: 5,
                    column: 'id',
                    initialId: item.id,
                    customNextIdFn: ({ triedIds }) => fetchNextCustomerId({ triedIds }),
                    buildRow: (candidateId) => ({
                      id: candidateId,
                      name: item.name,
                      phone: item.phone || '',
                      address: item.address || '',
                      tax_id: item.taxId || '',
                    }),
                  });
                  if (rowOk && assignedId) {
                    dispatch({ type: ACTIONS.ADD_CUSTOMER, payload: { ...item, id: assignedId } });
                  }
                }
              } else {
                console.error('Bulk insert customers error:', error);
              }
            }
          }
        }
      } 
      else if (action.type === ACTIONS.UPDATE_CUSTOMER) {
        const c = action.payload;
        const { error } = await supabase.from('customers').update({
          name: c.name,
          phone: c.phone || '',
          address: c.address || '',
          tax_id: c.taxId || ''
        }).eq('id', c.id);
        success = !error;
        if (error) {
          console.error('Update customer error:', error);
          Swal.fire({
            title: 'เกิดข้อผิดพลาดในการอัปเดตลูกค้า',
            text: 'กรุณาตรวจสอบว่าข้อมูลยาวเกินไปหรือไม่: ' + (error.message || JSON.stringify(error)),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      } 
      else if (action.type === ACTIONS.DELETE_CUSTOMER) {
        const { error } = await supabase.from('customers').delete().eq('id', action.payload);
        success = !error;
        if (error) console.error('Delete customer error:', error);
      } 
      else if (action.type === ACTIONS.ADD_USER) {
        const u = action.payload;
        const { error } = await supabase.from('users').insert({
          id: u.id,
          username: u.username,
          password: u.password,
          name: u.name,
          role: u.role,
          avatar: u.avatar || '👤'
        });
        success = !error;
        if (error) console.error('Add user error:', error);
      } 
      else if (action.type === ACTIONS.UPDATE_USER) {
        const u = action.payload;
        const { error } = await supabase.from('users').update({
          username: u.username,
          password: u.password,
          name: u.name,
          role: u.role,
          avatar: u.avatar || '👤'
        }).eq('id', u.id);
        success = !error;
        if (error) console.error('Update user error:', error);
      } 
      else if (action.type === ACTIONS.DELETE_USER) {
        const { error } = await supabase.from('users').delete().eq('id', action.payload);
        success = !error;
        if (error) console.error('Delete user error:', error);
      } 
      else if (action.type === ACTIONS.ADD_PROMOTION || action.type === 'ADD_PROMO') {
        const p = action.payload;
        const { error } = await supabase.from('promotions').insert({
          id: p.id,
          code: p.code,
          name: p.name,
          type: p.type,
          value: Number(p.value),
          min_purchase: Number(p.minPurchase || 0),
          active: !!p.active
        });
        success = !error;
        if (error) {
          console.error('Add promotion error:', error);
          Swal.fire({
            title: 'บันทึกโปรโมชั่นไม่สำเร็จ',
            text: error.code === '23505' ? `โค้ด "${p.code}" มีอยู่ในระบบแล้ว กรุณาใช้โค้ดอื่น` : (error.message || JSON.stringify(error)),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      } 
      else if (action.type === ACTIONS.UPDATE_PROMOTION) {
        const p = action.payload;
        const { error } = await supabase.from('promotions').update({
          code: p.code,
          name: p.name,
          type: p.type,
          value: Number(p.value),
          min_purchase: Number(p.minPurchase || 0),
          active: !!p.active
        }).eq('id', p.id);
        success = !error;
        if (error) {
          console.error('Update promotion error:', error);
          Swal.fire({
            title: 'อัปเดตโปรโมชั่นไม่สำเร็จ',
            text: error.message || JSON.stringify(error),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      } 
      else if (action.type === 'TOGGLE_PROMOTION' || action.type === 'TOGGLE_PROMO') {
        const promoId = typeof action.payload === 'object' ? action.payload.id : action.payload;
        const target = state.promotions.find(p => p.id === promoId);
        const newActive = (typeof action.payload === 'object' && action.payload.active !== undefined)
          ? action.payload.active
          : (target ? !target.active : true);
        const { error } = await supabase.from('promotions').update({
          active: newActive
        }).eq('id', promoId);
        success = !error;
        if (error) {
          console.error('Toggle promotion error:', error);
          Swal.fire({
            title: 'เปลี่ยนสถานะโปรโมชั่นไม่สำเร็จ',
            text: error.message || JSON.stringify(error),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      }
      else if (action.type === ACTIONS.DELETE_PROMOTION || action.type === 'DELETE_PROMO') {
        const promoId = typeof action.payload === 'object' ? action.payload.id : action.payload;
        const { error } = await supabase.from('promotions').delete().eq('id', promoId);
        success = !error;
        if (error) {
          console.error('Delete promotion error:', error);
          Swal.fire({
            title: 'ลบโปรโมชั่นไม่สำเร็จ',
            text: error.message || JSON.stringify(error),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
        }
      } 
      else if (action.type === ACTIONS.ADD_CATEGORY) {
        const c = action.payload;
        const { error } = await supabase.from('categories').insert({
          id: c.id,
          name: c.name,
          icon: c.icon || '📦'
        });
        success = !error;
        if (error) console.error('Add category error:', error);
      }
      else if (action.type === ACTIONS.UPDATE_CATEGORY) {
        const c = action.payload;
        const { error } = await supabase.from('categories').update({
          name: c.name,
          icon: c.icon || '📦'
        }).eq('id', c.id);
        success = !error;
        if (error) console.error('Update category error:', error);
      }
      else if (action.type === ACTIONS.DELETE_CATEGORY) {
        const { error } = await supabase.from('categories').delete().eq('id', action.payload);
        success = !error;
        if (error) console.error('Delete category error:', error);
      }
      else if (action.type === ACTIONS.UPDATE_STORE_INFO) {
        const s = action.payload;
        const { error } = await supabase.from('store_info').update({
          name: s.name,
          address: s.address,
          phone: s.phone,
          tax_id: s.taxId,
          tax_rate: Number(s.taxRate || 7)
        }).eq('id', 'main');
        success = !error;
        if (error) console.error('Update store info error:', error);
      }
      else if (action.type === ACTIONS.ADD_QUOTATION) {
        const q = action.payload;
        const originalQId = q.id;
        const { yymm } = getThaiYearMonth(q.date);
        const quotPrefix = `QT${yymm}-`;

        const {
          success: quotOk,
          id: finalQId,
          error: quotErr,
        } = await insertWithUniqueIdRetry({
          table: 'quotations',
          prefix: quotPrefix,
          pad: 3,
          column: 'id',
          initialId: q.id,
          buildRow: (candidateId) => ({
            id: candidateId,
            date: q.date,
            customer_type: q.customerType || 'general',
            customer_id: q.customerId || null,
            customer_name: q.customerName,
            customer_phone: q.customerPhone || null,
            customer_address: q.customerAddress || null,
            customer_tax_id: q.customerTaxId || null,
            company_branch: q.companyBranch || null,
            validity_days: q.validityDays || null,
            delivery_days: q.deliveryDays || null,
            payment_terms: q.paymentTerms || null,
            salesperson: q.salesperson || null,
            discount_amount: Number(q.discountAmount || 0),
            shipping_cost: Number(q.shippingCost || 0),
            installation_cost: Number(q.installationCost || 0),
            vat_type: q.vatType || 'inclusive',
            subtotal: Number(q.subtotal || 0),
            tax: Number(q.tax || 0),
            total: Number(q.total || 0),
          }),
        });

        if (!quotOk || quotErr) {
          console.error('Add quotation error:', quotErr);
          Swal.fire({
            title: 'เกิดข้อผิดพลาดในการบันทึกใบเสนอราคา',
            text: 'กรุณาอัปเดตตารางฐานข้อมูลใน Supabase: ' + (quotErr?.message || JSON.stringify(quotErr)),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
          success = false;
        } else {
          q.id = finalQId;
          dispatch({ type: ACTIONS.ADD_QUOTATION, payload: { ...q, id: finalQId } });
          if (Array.isArray(q.items) && q.items.length > 0) {
            const quotItemsPayload = q.items.map((item) => ({
              quotation_id: finalQId,
              product_id: item.productId,
              product_name: item.name,
              quantity: Number(item.quantity || 1),
              sell_price: Number(item.sellPrice || 0),
              unit: item.unit || 'เครื่อง',
            }));
            const { error: itemErr } = await supabase.from('quotation_items').insert(quotItemsPayload);
            if (itemErr) {
              console.error('Add quotation item error:', itemErr);
              Swal.fire({
                title: 'เกิดข้อผิดพลาดในการบันทึกสินค้า',
                text: itemErr.message || JSON.stringify(itemErr),
                icon: 'error',
                confirmButtonText: 'ตกลง',
              });
              success = false;
            }
          }
          refreshSales();
        }
      }
      else if (action.type === ACTIONS.UPDATE_QUOTATION) {
        const q = action.payload;
        const { error: quotErr } = await supabase.from('quotations').update({
          date: q.date,
          customer_type: q.customerType || 'general',
          customer_id: q.customerId || null,
          customer_name: q.customerName,
          customer_phone: q.customerPhone || null,
          customer_address: q.customerAddress || null,
          customer_tax_id: q.customerTaxId || null,
          company_branch: q.companyBranch || null,
          validity_days: q.validityDays || null,
          delivery_days: q.deliveryDays || null,
          payment_terms: q.paymentTerms || null,
          salesperson: q.salesperson || null,
          discount_amount: Number(q.discountAmount || 0),
          shipping_cost: Number(q.shippingCost || 0),
          installation_cost: Number(q.installationCost || 0),
          vat_type: q.vatType || 'inclusive',
          subtotal: Number(q.subtotal || 0),
          tax: Number(q.tax || 0),
          total: Number(q.total || 0)
        }).eq('id', q.id);

        if (quotErr) {
          console.error('Update quotation error:', quotErr);
          Swal.fire({
            title: 'เกิดข้อผิดพลาดในการแก้ไขใบเสนอราคา',
            text: 'กรุณาอัปเดตตารางฐานข้อมูลใน Supabase: ' + (quotErr.message || JSON.stringify(quotErr)),
            icon: 'error',
            confirmButtonText: 'ตกลง'
          });
          success = false;
        } else {
          const { error: delErr } = await supabase.from('quotation_items').delete().eq('quotation_id', q.id);
          if (delErr) {
            console.error('Delete old quotation items error:', delErr);
            success = false;
          } else {
            for (const item of q.items || []) {
              const { error: itemErr } = await supabase.from('quotation_items').insert({
                quotation_id: q.id,
                product_id: item.productId,
                product_name: item.name,
                quantity: Number(item.quantity || 1),
                sell_price: Number(item.sellPrice || 0),
                unit: item.unit || 'เครื่อง'
              });
              if (itemErr) {
                console.error('Add quotation item error:', itemErr);
                success = false;
                break;
              }
            }
          }
        }
      }
      else if (action.type === ACTIONS.DELETE_QUOTATION) {
        const { error: delErr } = await supabase.from('quotations').delete().eq('id', action.payload);
        if (delErr) {
          console.error('Delete quotation error:', delErr);
          success = false;
        }
      }

      // ── Customer Repair CRUD ──────────────────────────────────
      else if (action.type === ACTIONS.ADD_CUSTOMER_REPAIR) {
        const r = action.payload;
        const { yymm } = getThaiYearMonth(r.date);
        const {
          success: insOk,
          id: finalId,
          error,
        } = await insertWithUniqueIdRetry({
          table: 'customer_repairs',
          prefix: `SR${yymm}-`,
          pad: 3,
          column: 'id',
          initialId: r.id,
          buildRow: (candidateId) => ({
            id: candidateId,
            date: r.date,
            customer_name: r.customerName,
            customer_phone: r.customerPhone || null,
            customer_address: r.customerAddress || null,
            province: r.province || null,
            location_url: r.locationUrl || null,
            appointment_date: r.appointmentDate || null,
            machine_model: r.machineModel,
            symptoms: r.symptoms || null,
            technician: r.technician || null,
            status: r.status || 'รอนัดวัน',
            estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
            actual_cost: r.actualCost ? Number(r.actualCost) : null,
            notes: r.notes || null,
          }),
        });
        const assignedId = (insOk && finalId) ? finalId : r.id;
        r.id = assignedId;
        dispatch({ type: ACTIONS.ADD_CUSTOMER_REPAIR, payload: { ...r, id: assignedId } });
        if (error) {
          console.error('Add customer repair Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'บันทึกในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)) + '\n(กรุณารันไฟล์ repair_tables.sql ใน Supabase SQL Editor)',
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        } else {
          refreshSales();
        }
      }
      else if (action.type === ACTIONS.UPDATE_CUSTOMER_REPAIR) {
        const r = action.payload;
        const { error } = await supabase.from('customer_repairs').update({
          customer_name: r.customerName,
          customer_phone: r.customerPhone || null,
          customer_address: r.customerAddress || null,
          province: r.province || null,
          location_url: r.locationUrl || null,
          appointment_date: r.appointmentDate || null,
          machine_model: r.machineModel,
          symptoms: r.symptoms || null,
          technician: r.technician || null,
          status: r.status,
          estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
          actual_cost: r.actualCost ? Number(r.actualCost) : null,
          notes: r.notes || null,
        }).eq('id', r.id);
        if (error) {
          console.error('Update customer repair Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'อัปเดตในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)),
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        }
      }
      else if (action.type === ACTIONS.DELETE_CUSTOMER_REPAIR) {
        const { error } = await supabase.from('customer_repairs').delete().eq('id', action.payload);
        if (error) { console.error('Delete customer repair Supabase error:', error); }
      }

      // ── Shop Repair CRUD ──────────────────────────────────────
      else if (action.type === ACTIONS.ADD_SHOP_REPAIR) {
        const r = action.payload;
        const { yymm } = getThaiYearMonth(r.date);
        const {
          success: insOk,
          id: finalId,
          error,
        } = await insertWithUniqueIdRetry({
          table: 'shop_repairs',
          prefix: `WS${yymm}-`,
          pad: 3,
          column: 'id',
          initialId: r.id,
          buildRow: (candidateId) => ({
            id: candidateId,
            date: r.date,
            customer_name: r.customerName,
            customer_phone: r.customerPhone || null,
            customer_address: r.customerAddress || null,
            province: r.province || null,
            machine_model: r.machineModel,
            symptoms: r.symptoms || null,
            technician: r.technician || null,
            status: r.status || 'รอนัดวัน',
            estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
            actual_cost: r.actualCost ? Number(r.actualCost) : null,
            notes: r.notes || null,
          }),
        });
        const assignedId = (insOk && finalId) ? finalId : r.id;
        r.id = assignedId;
        dispatch({ type: ACTIONS.ADD_SHOP_REPAIR, payload: { ...r, id: assignedId } });
        if (error) {
          console.error('Add shop repair Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'บันทึกในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)) + '\n(กรุณารันไฟล์ repair_tables.sql ใน Supabase SQL Editor)',
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        } else {
          refreshSales();
        }
      }
      else if (action.type === ACTIONS.UPDATE_SHOP_REPAIR) {
        const r = action.payload;
        const { error } = await supabase.from('shop_repairs').update({
          customer_name: r.customerName,
          customer_phone: r.customerPhone || null,
          customer_address: r.customerAddress || null,
          province: r.province || null,
          machine_model: r.machineModel,
          symptoms: r.symptoms || null,
          technician: r.technician || null,
          status: r.status,
          estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
          actual_cost: r.actualCost ? Number(r.actualCost) : null,
          notes: r.notes || null,
        }).eq('id', r.id);
        if (error) {
          console.error('Update shop repair Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'อัปเดตในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)),
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        }
      }
      else if (action.type === ACTIONS.DELETE_SHOP_REPAIR) {
        const { error } = await supabase.from('shop_repairs').delete().eq('id', action.payload);
        if (error) { console.error('Delete shop repair Supabase error:', error); }
      }

      // ── Customer Delivery CRUD ────────────────────────────────
      else if (action.type === ACTIONS.ADD_CUSTOMER_DELIVERY) {
        const r = action.payload;
        const { yymm } = getThaiYearMonth(r.date);
        const {
          success: insOk,
          id: finalId,
          error,
        } = await insertWithUniqueIdRetry({
          table: 'customer_deliveries',
          prefix: `DL${yymm}-`,
          pad: 3,
          column: 'id',
          initialId: r.id,
          buildRow: (candidateId) => ({
            id: candidateId,
            date: r.date,
            customer_name: r.customerName,
            customer_phone: r.customerPhone || null,
            customer_address: r.customerAddress || null,
            province: r.province || null,
            location_url: r.locationUrl || null,
            appointment_date: r.appointmentDate || null,
            machine_model: r.machineModel,
            symptoms: r.symptoms || null,
            technician: r.technician || null,
            status: r.status || 'รอนัดวัน',
            estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
            actual_cost: r.actualCost ? Number(r.actualCost) : null,
            notes: r.notes || null,
          }),
        });
        const assignedId = (insOk && finalId) ? finalId : r.id;
        r.id = assignedId;
        dispatch({ type: ACTIONS.ADD_CUSTOMER_DELIVERY, payload: { ...r, id: assignedId } });
        if (error) {
          console.error('Add customer delivery Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'บันทึกในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)) + '\n(กรุณารันไฟล์ repair_tables.sql ใน Supabase SQL Editor)',
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        } else {
          refreshSales();
        }
      }
      else if (action.type === ACTIONS.UPDATE_CUSTOMER_DELIVERY) {
        const r = action.payload;
        const { error } = await supabase.from('customer_deliveries').update({
          customer_name: r.customerName,
          customer_phone: r.customerPhone || null,
          customer_address: r.customerAddress || null,
          province: r.province || null,
          location_url: r.locationUrl || null,
          appointment_date: r.appointmentDate || null,
          machine_model: r.machineModel,
          symptoms: r.symptoms || null,
          technician: r.technician || null,
          status: r.status,
          estimated_cost: r.estimatedCost ? Number(r.estimatedCost) : null,
          actual_cost: r.actualCost ? Number(r.actualCost) : null,
          notes: r.notes || null,
        }).eq('id', r.id);
        if (error) {
          console.error('Update customer delivery Supabase error:', error);
          Swal.fire({
            title: 'แจ้งเตือนการเชื่อมต่อฐานข้อมูล',
            text: 'อัปเดตในเครื่องเรียบร้อยแล้ว แต่ยังไม่สามารถบันทึกลง Supabase ได้: ' + (error.message || JSON.stringify(error)),
            icon: 'warning',
            confirmButtonText: 'ตกลง'
          });
        }
      }
      else if (action.type === ACTIONS.DELETE_CUSTOMER_DELIVERY) {
        const { error } = await supabase.from('customer_deliveries').delete().eq('id', action.payload);
        if (error) { console.error('Delete customer delivery Supabase error:', error); }
      }

      // Execute local UI states directly (e.g. login/logout)
      if (action.type === ACTIONS.LOGIN_USER || action.type === ACTIONS.LOGOUT_USER) {
        dispatch(action);
      }
      return success;
    } catch (err) {
      console.error('Database error executing dispatch action:', action.type, err.message);
      return false;
    }
  }, [refreshData, refreshSales]);

  // ─── Helpers ───
  const getProductById = useCallback((id) => state.products.find((p) => p.id === id) || null, [state.products]);
  const getProductByBarcode = useCallback((barcode) => state.products.find((p) => p.barcode === barcode) || null, [state.products]);
  const getLowStockProducts = useCallback(() => state.products.filter((p) => p.stock <= p.minStock && p.stock > 0), [state.products]);
  const getOutOfStockProducts = useCallback(() => state.products.filter((p) => p.stock === 0), [state.products]);
  const getTodaySales = useCallback(() => {
    const today = new Date().toDateString();
    return state.sales.filter((s) => new Date(s.date).toDateString() === today);
  }, [state.sales]);

  const getSalesByDateRange = useCallback((start, end) => {
    const s = new Date(start); s.setHours(0,0,0,0);
    const e = new Date(end); e.setHours(23,59,59,999);
    return state.sales.filter((sale) => {
      const d = new Date(sale.date);
      return d >= s && d <= e;
    });
  }, [state.sales]);

  const getSalesSummary = useCallback((days = 30) => {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    const salesInRange = state.sales.filter((s) => new Date(s.date) >= startDate);
    const totalRevenue = salesInRange.reduce((sum, s) => sum + s.total, 0);
    const byPaymentMethod = salesInRange.reduce((acc, sale) => {
      acc[sale.paymentMethod] = (acc[sale.paymentMethod] || 0) + sale.total;
      return acc;
    }, {});
    return { totalRevenue, byPaymentMethod };
  }, [state.sales]);

  const getTopSellingProducts = useCallback((salesList, limit = 5) => {
    const map = {};
    const list = salesList || state.sales;
    list.forEach((sale) => {
      sale.items.forEach((item) => {
        if (!map[item.productId]) {
          map[item.productId] = { name: item.name, quantity: 0, revenue: 0 };
        }
        map[item.productId].quantity += item.quantity;
        map[item.productId].revenue += (item.total || item.subtotal || (item.sellPrice * item.quantity));
      });
    });
    return Object.entries(map)
      .map(([id, data]) => ({ id, ...data }))
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, limit);
  }, [state.sales]);

  const getSlowSellingProducts = useCallback((salesList, limit = 5) => {
    const map = {};
    const list = salesList || state.sales;
    state.products.forEach((p) => {
      map[p.id] = { name: p.name, quantity: 0, revenue: 0 };
    });
    list.forEach((sale) => {
      sale.items.forEach((item) => {
        if (map[item.productId]) {
          map[item.productId].quantity += item.quantity;
          map[item.productId].revenue += (item.total || item.subtotal || (item.sellPrice * item.quantity));
        }
      });
    });
    return Object.entries(map)
      .map(([id, data]) => ({ id, ...data }))
      .sort((a, b) => a.quantity - b.quantity)
      .slice(0, limit);
  }, [state.products, state.sales]);

  const getActivePromotions = useCallback(() => state.promotions.filter((p) => p.active), [state.promotions]);
  
  const validatePromoCode = useCallback((code, subtotal) => {
    const promo = state.promotions.find((p) => p.code.toUpperCase() === code.toUpperCase() && p.active);
    if (!promo) return { valid: false, message: 'รหัสไม่ถูกต้อง' };
    if (subtotal < promo.minPurchase) return { valid: false, message: 'ยอดไม่ถึงขั้นต่ำ' };
    const discount = promo.type === 'percent' ? Math.round((subtotal * promo.value) / 100) : promo.value;
    return { valid: true, promo, discount: Math.min(discount, subtotal) };
  }, [state.promotions]);

  const resetToDefaults = useCallback(async () => {
    console.warn("Reset to default is disabled on database mode.");
  }, []);

  const contextValue = useMemo(
    () => ({
      state,
      dispatch: asyncDispatch, // Inject asyncDispatch middleware
      refreshData,
      refreshSales,
      getProductById,
      getProductByBarcode,
      getLowStockProducts,
      getOutOfStockProducts,
      getTodaySales,
      getSalesByDateRange,
      getSalesSummary,
      getTopSellingProducts,
      getSlowSellingProducts,
      getActivePromotions,
      validatePromoCode,
      resetToDefaults,
    }),
    [
      state,
      asyncDispatch,
      refreshData,
      refreshSales,
      getProductById,
      getProductByBarcode,
      getLowStockProducts,
      getOutOfStockProducts,
      getTodaySales,
      getSalesByDateRange,
      getSalesSummary,
      getTopSellingProducts,
      getSlowSellingProducts,
      getActivePromotions,
      validatePromoCode,
      resetToDefaults,
    ]
  );

  return (
    <StoreContext.Provider value={contextValue}>
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const context = useContext(StoreContext);
  if (!context) {
    throw new Error('useStore ต้องใช้ภายใน StoreProvider เท่านั้น');
  }
  return context;
}

export default StoreContext;
