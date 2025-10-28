#!/usr/bin/env node
/**
 * Magento MCP Server - HTTP/SSE Version
 *
 * This runs the MCP server over HTTP with Server-Sent Events,
 * allowing it to be accessed from any project over the network.
 *
 * Usage:
 *   node mcp-server-http.js
 *
 * The server will be available at:
 *   http://localhost:3000
 */

const express = require('express');
const bodyParser = require('body-parser');
const dotenv = require('dotenv');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const axios = require('axios');
const { format, parseISO, isValid, subDays, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear } = require('date-fns');
const { generateMagentoAuthHeader } = require('./magento-oauth');

// Load environment variables
dotenv.config();

// Configuration
const PORT = process.env.MCP_SERVER_PORT || 3000;
const HOST = process.env.MCP_SERVER_HOST || 'localhost';

// Magento OAuth Configuration
const MAGENTO_BASE_URL = process.env.MAGENTO_URL || 'https://magento.winshot.co';
const MAGENTO_OAUTH_CONFIG = {
  consumerKey: process.env.MAGENTO_CONSUMER_KEY,
  consumerSecret: process.env.MAGENTO_CONSUMER_SECRET,
  accessToken: process.env.MAGENTO_ACCESS_TOKEN,
  accessTokenSecret: process.env.MAGENTO_ACCESS_TOKEN_SECRET,
};

// Validate credentials
if (!MAGENTO_OAUTH_CONFIG.consumerKey || !MAGENTO_OAUTH_CONFIG.consumerSecret ||
    !MAGENTO_OAUTH_CONFIG.accessToken || !MAGENTO_OAUTH_CONFIG.accessTokenSecret) {
  console.error('ERROR: All Magento OAuth environment variables are required');
  process.exit(1);
}

// Import helper functions from mcp-server-oauth.js
function parseDateExpression(dateExpression) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();

  const normalizedExpression = dateExpression.toLowerCase().trim();

  switch (normalizedExpression) {
    case 'today':
      return {
        startDate: startOfDay(now),
        endDate: endOfDay(now),
        description: 'Today'
      };
    case 'yesterday':
      const yesterday = subDays(now, 1);
      return {
        startDate: startOfDay(yesterday),
        endDate: endOfDay(yesterday),
        description: 'Yesterday'
      };
    case 'this week':
      return {
        startDate: startOfWeek(now, { weekStartsOn: 1 }),
        endDate: endOfDay(now),
        description: 'This week'
      };
    case 'last week':
      const lastWeekStart = subDays(startOfWeek(now, { weekStartsOn: 1 }), 7);
      const lastWeekEnd = subDays(endOfWeek(now, { weekStartsOn: 1 }), 7);
      return {
        startDate: lastWeekStart,
        endDate: lastWeekEnd,
        description: 'Last week'
      };
    case 'this month':
      return {
        startDate: startOfMonth(now),
        endDate: endOfDay(now),
        description: 'This month'
      };
    case 'last month':
      const lastMonth = new Date(currentYear, currentMonth - 1, 1);
      return {
        startDate: startOfMonth(lastMonth),
        endDate: endOfMonth(lastMonth),
        description: 'Last month'
      };
    case 'ytd':
    case 'year to date':
      return {
        startDate: startOfYear(now),
        endDate: endOfDay(now),
        description: 'Year to date'
      };
    default:
      const parsedDate = parseISO(normalizedExpression);
      if (isValid(parsedDate)) {
        return {
          startDate: startOfDay(parsedDate),
          endDate: endOfDay(parsedDate),
          description: format(parsedDate, 'yyyy-MM-dd')
        };
      }
      throw new Error(`Invalid date expression: ${dateExpression}`);
  }
}

function endOfYear(date) {
  return new Date(date.getFullYear(), 11, 31, 23, 59, 59, 999);
}

function formatDateForMagento(date) {
  return format(date, "yyyy-MM-dd HH:mm:ss");
}

function buildDateRangeFilter(field, startDate, endDate) {
  const formattedStartDate = formatDateForMagento(startDate);
  const formattedEndDate = formatDateForMagento(endDate);

  return [
    `searchCriteria[filter_groups][0][filters][0][field]=${field}`,
    `searchCriteria[filter_groups][0][filters][0][value]=${encodeURIComponent(formattedStartDate)}`,
    `searchCriteria[filter_groups][0][filters][0][condition_type]=gteq`,
    `searchCriteria[filter_groups][1][filters][0][field]=${field}`,
    `searchCriteria[filter_groups][1][filters][0][value]=${encodeURIComponent(formattedEndDate)}`,
    `searchCriteria[filter_groups][1][filters][0][condition_type]=lteq`
  ].join('&');
}

function normalizeCountry(country) {
  const countryInput = country.trim().toLowerCase();
  const countryMap = {
    'netherlands': 'NL', 'the netherlands': 'NL', 'holland': 'NL', 'nl': 'NL',
    'united states': 'US', 'usa': 'US', 'us': 'US', 'america': 'US',
    'united kingdom': 'GB', 'uk': 'GB', 'great britain': 'GB', 'gb': 'GB',
    'canada': 'CA', 'ca': 'CA'
  };

  return [countryMap[countryInput] || countryInput.toUpperCase()];
}

async function fetchAllPages(endpoint, baseSearchCriteria) {
  const pageSize = 100;
  let currentPage = 1;
  let allItems = [];
  let totalCount = 0;

  do {
    let currentPageSearchCriteria = baseSearchCriteria;
    if (!currentPageSearchCriteria.includes('searchCriteria[pageSize]')) {
      currentPageSearchCriteria += `&searchCriteria[pageSize]=${pageSize}`;
    }
    if (!currentPageSearchCriteria.includes('searchCriteria[currentPage]')) {
      currentPageSearchCriteria += `&searchCriteria[currentPage]=${currentPage}`;
    }

    const responseData = await callMagentoApi(`${endpoint}?${currentPageSearchCriteria}`);

    if (responseData.items && Array.isArray(responseData.items)) {
      allItems = allItems.concat(responseData.items);
    }

    if (currentPage === 1) {
      totalCount = responseData.total_count || 0;
    }

    if (totalCount <= allItems.length || !responseData.items || responseData.items.length < pageSize) {
      break;
    }

    currentPage++;
  } while (true);

  return allItems;
}

async function callMagentoApi(endpoint, method = 'GET', data = null) {
  try {
    const url = `${MAGENTO_BASE_URL}/rest/V1${endpoint}`;
    const authHeader = generateMagentoAuthHeader(MAGENTO_OAUTH_CONFIG, method, url, {});

    const headers = {
      'Authorization': authHeader,
      'Content-Type': 'application/json'
    };

    const config = {
      method,
      url,
      headers,
      data: data ? JSON.stringify(data) : undefined,
      httpsAgent: new (require('https').Agent)({
        rejectUnauthorized: false
      })
    };

    const response = await axios(config);
    return response.data;
  } catch (error) {
    console.error('Magento API Error:', error.response?.data || error.message);
    throw error;
  }
}

// Create Express app
const app = express();
app.use(bodyParser.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'magento-mcp-server',
    version: '1.0.0',
    magento_url: MAGENTO_BASE_URL
  });
});

// List all available tools
app.get('/tools', async (req, res) => {
  try {
    const tools = [
      {
        name: 'get_product_by_sku',
        description: 'Get detailed information about a product by its SKU',
        inputSchema: {
          type: 'object',
          properties: {
            sku: { type: 'string', description: 'The SKU of the product' }
          },
          required: ['sku']
        }
      },
      {
        name: 'search_products',
        description: 'Search for products using Magento search criteria',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
            page_size: { type: 'number', description: 'Results per page (default: 10)' },
            current_page: { type: 'number', description: 'Page number (default: 1)' }
          },
          required: ['query']
        }
      },
      {
        name: 'get_revenue',
        description: 'Get the total revenue for a given date range',
        inputSchema: {
          type: 'object',
          properties: {
            date_range: { type: 'string', description: 'Date range (e.g., "today", "last month", "ytd")' },
            status: { type: 'string', description: 'Filter by order status' },
            include_tax: { type: 'boolean', description: 'Include tax (default: true)' }
          },
          required: ['date_range']
        }
      },
      {
        name: 'get_order_count',
        description: 'Get the number of orders for a given date range',
        inputSchema: {
          type: 'object',
          properties: {
            date_range: { type: 'string', description: 'Date range' },
            status: { type: 'string', description: 'Filter by order status' }
          },
          required: ['date_range']
        }
      },
      {
        name: 'get_product_sales',
        description: 'Get statistics about products sold in a date range',
        inputSchema: {
          type: 'object',
          properties: {
            date_range: { type: 'string', description: 'Date range' },
            status: { type: 'string', description: 'Filter by order status' },
            country: { type: 'string', description: 'Filter by country' }
          },
          required: ['date_range']
        }
      }
    ];

    res.json({ tools });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Execute a tool
app.post('/tools/execute', async (req, res) => {
  const { tool, arguments: args } = req.body;

  try {
    let result;

    switch (tool) {
      case 'get_product_by_sku':
        const productData = await callMagentoApi(`/products/${args.sku}`);
        result = productData;
        break;

      case 'search_products':
        const searchCriteria = `searchCriteria[filter_groups][0][filters][0][field]=name&` +
                              `searchCriteria[filter_groups][0][filters][0][value]=%25${encodeURIComponent(args.query)}%25&` +
                              `searchCriteria[filter_groups][0][filters][0][condition_type]=like&` +
                              `searchCriteria[pageSize]=${args.page_size || 10}&` +
                              `searchCriteria[currentPage]=${args.current_page || 1}`;
        result = await callMagentoApi(`/products?${searchCriteria}`);
        break;

      case 'get_revenue':
        const dateRange = parseDateExpression(args.date_range);
        let searchCrit = buildDateRangeFilter('created_at', dateRange.startDate, dateRange.endDate);

        if (args.status) {
          searchCrit += `&searchCriteria[filter_groups][2][filters][0][field]=status&` +
                       `searchCriteria[filter_groups][2][filters][0][value]=${encodeURIComponent(args.status)}&` +
                       `searchCriteria[filter_groups][2][filters][0][condition_type]=eq`;
        }

        const allOrders = await fetchAllPages('/orders', searchCrit);

        let totalRevenue = 0;
        let totalTax = 0;

        allOrders.forEach(order => {
          totalRevenue += parseFloat(order.grand_total || 0);
          totalTax += parseFloat(order.tax_amount || 0);
        });

        const includeTax = args.include_tax !== false;
        const finalRevenue = includeTax ? totalRevenue : (totalRevenue - totalTax);

        result = {
          query: {
            date_range: dateRange.description,
            status: args.status || 'All',
            include_tax: includeTax,
            period: {
              start_date: format(dateRange.startDate, 'yyyy-MM-dd'),
              end_date: format(dateRange.endDate, 'yyyy-MM-dd')
            }
          },
          result: {
            revenue: parseFloat(finalRevenue.toFixed(2)),
            currency: 'USD',
            order_count: allOrders.length,
            average_order_value: allOrders.length > 0 ? parseFloat((finalRevenue / allOrders.length).toFixed(2)) : 0,
            tax_amount: parseFloat(totalTax.toFixed(2))
          }
        };
        break;

      case 'get_order_count':
        const dateRangeOrder = parseDateExpression(args.date_range);
        let orderSearchCrit = buildDateRangeFilter('created_at', dateRangeOrder.startDate, dateRangeOrder.endDate);

        if (args.status) {
          orderSearchCrit += `&searchCriteria[filter_groups][2][filters][0][field]=status&` +
                            `searchCriteria[filter_groups][2][filters][0][value]=${encodeURIComponent(args.status)}&` +
                            `searchCriteria[filter_groups][2][filters][0][condition_type]=eq`;
        }

        orderSearchCrit += `&searchCriteria[pageSize]=1&searchCriteria[currentPage]=1`;
        const ordersData = await callMagentoApi(`/orders?${orderSearchCrit}`);

        result = {
          query: {
            date_range: dateRangeOrder.description,
            status: args.status || 'All',
            period: {
              start_date: format(dateRangeOrder.startDate, 'yyyy-MM-dd'),
              end_date: format(dateRangeOrder.endDate, 'yyyy-MM-dd')
            }
          },
          result: {
            order_count: ordersData.total_count || 0
          }
        };
        break;

      case 'get_product_sales':
        const salesDateRange = parseDateExpression(args.date_range);
        let salesSearchCrit = buildDateRangeFilter('created_at', salesDateRange.startDate, salesDateRange.endDate);

        if (args.status) {
          salesSearchCrit += `&searchCriteria[filter_groups][2][filters][0][field]=status&` +
                            `searchCriteria[filter_groups][2][filters][0][value]=${encodeURIComponent(args.status)}&` +
                            `searchCriteria[filter_groups][2][filters][0][condition_type]=eq`;
        }

        const salesOrders = await fetchAllPages('/orders', salesSearchCrit);
        let filteredOrders = salesOrders;

        if (args.country) {
          const normalizedCountry = normalizeCountry(args.country);
          filteredOrders = salesOrders.filter(order => {
            const billingCountry = order.billing_address?.country_id;
            const shippingCountry = order.extension_attributes?.shipping_assignments?.[0]?.shipping?.address?.country_id;
            return normalizedCountry.includes(billingCountry) || normalizedCountry.includes(shippingCountry);
          });
        }

        let totalProductQuantity = 0;
        let salesRevenue = 0;
        let productCounts = {};

        filteredOrders.forEach(order => {
          salesRevenue += parseFloat(order.grand_total || 0);
          if (order.items && Array.isArray(order.items)) {
            order.items.forEach(item => {
              const quantity = parseFloat(item.qty_ordered || 0);
              totalProductQuantity += quantity;

              const sku = item.sku;
              if (sku) {
                if (!productCounts[sku]) {
                  productCounts[sku] = {
                    name: item.name,
                    quantity: 0,
                    revenue: 0
                  };
                }
                productCounts[sku].quantity += quantity;
                productCounts[sku].revenue += parseFloat(item.row_total || 0);
              }
            });
          }
        });

        const topProducts = Object.entries(productCounts)
          .map(([sku, data]) => ({
            sku,
            name: data.name,
            quantity: data.quantity,
            revenue: data.revenue
          }))
          .sort((a, b) => b.quantity - a.quantity)
          .slice(0, 10);

        result = {
          query: {
            date_range: salesDateRange.description,
            status: args.status || 'All',
            country: args.country || 'All',
            period: {
              start_date: format(salesDateRange.startDate, 'yyyy-MM-dd'),
              end_date: format(salesDateRange.endDate, 'yyyy-MM-dd')
            }
          },
          result: {
            total_orders: filteredOrders.length,
            total_product_quantity: totalProductQuantity,
            total_revenue: parseFloat(salesRevenue.toFixed(2)),
            average_products_per_order: filteredOrders.length > 0 ? parseFloat((totalProductQuantity / filteredOrders.length).toFixed(2)) : 0,
            top_products: topProducts
          }
        };
        break;

      default:
        return res.status(404).json({ error: `Tool '${tool}' not found` });
    }

    res.json({ result });
  } catch (error) {
    console.error('Tool execution error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Start server
app.listen(PORT, HOST, () => {
  console.log('╔════════════════════════════════════════════════════════════╗');
  console.log('║   Magento MCP Server (HTTP) - Running                     ║');
  console.log('╚════════════════════════════════════════════════════════════╝');
  console.log('');
  console.log(`🚀 Server URL: http://${HOST}:${PORT}`);
  console.log(`🏪 Magento Store: ${MAGENTO_BASE_URL}`);
  console.log('');
  console.log('Available Endpoints:');
  console.log(`  GET  http://${HOST}:${PORT}/health       - Health check`);
  console.log(`  GET  http://${HOST}:${PORT}/tools        - List tools`);
  console.log(`  POST http://${HOST}:${PORT}/tools/execute - Execute tool`);
  console.log('');
  console.log('Press Ctrl+C to stop');
  console.log('════════════════════════════════════════════════════════════');
});
