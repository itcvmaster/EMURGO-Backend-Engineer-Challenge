import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { Pool } from 'pg';
import { createHash } from 'crypto';

// Test database setup
const testDatabaseUrl = process.env.DATABASE_URL || 'postgres://myuser:mypassword@localhost:5432/mydatabase';
let pool: Pool;

// Helper function to calculate block ID
function calculateBlockId(height: number, transactionIds: string[]): string {
  const combined = height + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

// Helper function to make API requests
async function makeRequest(method: string, path: string, body?: any) {
  const url = `http://localhost:3000${path}`;
  const options: RequestInit = {
    method,
    headers: {
      'Content-Type': 'application/json',
    },
  };
  
  if (body) {
    options.body = JSON.stringify(body);
  }
  
  return fetch(url, options);
}

// Helper function to clear database
async function clearDatabase() {
  await pool.query('DELETE FROM rollback_log');
  await pool.query('DELETE FROM transaction_outputs');
  await pool.query('DELETE FROM address_balances');
  await pool.query('DELETE FROM blocks');
}

beforeEach(async () => {
  pool = new Pool({ connectionString: testDatabaseUrl });
  await clearDatabase();
});

afterEach(async () => {
  await pool.end();
});

describe('Blockchain Indexer API', () => {
  describe('POST /blocks', () => {
    test('should process valid first block', async () => {
      const block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await makeRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
    });

    test('should reject invalid height', async () => {
      const block = {
        id: calculateBlockId(2, ['tx1']),
        height: 2, // Should be 1 for first block
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await makeRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Invalid height');
    });

    test('should reject invalid block ID', async () => {
      const block = {
        id: 'invalid_id',
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await makeRequest('POST', '/blocks', block);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Invalid block ID');
    });

    test('should reject input/output mismatch', async () => {
      // First create a valid block
      const block1 = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await makeRequest('POST', '/blocks', block1);

      // Then try to spend more than available
      const block2 = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [{ address: 'addr2', value: 15 }] // More than available
        }]
      };

      const response = await makeRequest('POST', '/blocks', block2);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Input/output mismatch');
    });

    test('should process valid transaction chain', async () => {
      // Block 1: addr1 receives 10
      const block1 = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      let response = await makeRequest('POST', '/blocks', block1);
      expect(response.status).toBe(200);

      // Block 2: addr1 spends 10, sends 4 to addr2, 6 to addr3
      const block2 = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      response = await makeRequest('POST', '/blocks', block2);
      expect(response.status).toBe(200);
    });
  });

  describe('GET /balance/:address', () => {
    test('should return 0 for non-existent address', async () => {
      const response = await makeRequest('GET', '/balance/nonexistent');
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.balance).toBe(0);
    });

    test('should return correct balance after transactions', async () => {
      // Create first block
      const block1 = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await makeRequest('POST', '/blocks', block1);

      // Check balance
      let response = await makeRequest('GET', '/balance/addr1');
      let data = await response.json();
      expect(data.balance).toBe(10);

      // Create second block
      const block2 = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      await makeRequest('POST', '/blocks', block2);

      // Check balances
      response = await makeRequest('GET', '/balance/addr1');
      data = await response.json();
      expect(data.balance).toBe(0);

      response = await makeRequest('GET', '/balance/addr2');
      data = await response.json();
      expect(data.balance).toBe(4);

      response = await makeRequest('GET', '/balance/addr3');
      data = await response.json();
      expect(data.balance).toBe(6);
    });
  });

  describe('POST /rollback', () => {
    test('should rollback to previous height', async () => {
      // Create first block
      const block1 = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await makeRequest('POST', '/blocks', block1);

      // Create second block
      const block2 = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      await makeRequest('POST', '/blocks', block2);

      // Rollback to height 1
      const response = await makeRequest('POST', '/rollback?height=1');
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);

      // Check that balances are rolled back
      let balanceResponse = await makeRequest('GET', '/balance/addr1');
      let balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(10);

      balanceResponse = await makeRequest('GET', '/balance/addr2');
      balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(0);

      balanceResponse = await makeRequest('GET', '/balance/addr3');
      balanceData = await balanceResponse.json();
      expect(balanceData.balance).toBe(0);
    });

    test('should reject rollback to current or future height', async () => {
      const response = await makeRequest('POST', '/rollback?height=1');
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Cannot rollback');
    });

    test('should reject rollback distance > 2000', async () => {
      const response = await makeRequest('POST', '/rollback?height=-1000');
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain('Rollback distance exceeds maximum');
    });
  });
});