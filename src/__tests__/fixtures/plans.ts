/** EXPLAIN output captured from PostgreSQL 16. */
export const PLANS = {
  parallelAnalyze: `Sort  (cost=5045.98..5046.01 rows=10 width=47) (actual time=21.389..22.359 rows=10 loops=1)
  Sort Key: (sum(o.total)) DESC
  Sort Method: quicksort  Memory: 25kB
  Buffers: shared hit=1398
  ->  Finalize GroupAggregate  (cost=5044.44..5045.82 rows=10 width=47) (actual time=21.377..22.354 rows=10 loops=1)
        Group Key: c.city
        Buffers: shared hit=1398
        ->  Gather Merge  (cost=5044.44..5045.59 rows=10 width=47) (actual time=21.370..22.342 rows=20 loops=1)
              Workers Planned: 1
              Workers Launched: 1
              Buffers: shared hit=1398
              ->  Sort  (cost=4044.43..4044.46 rows=10 width=47) (actual time=19.690..19.691 rows=10 loops=2)
                    Sort Key: c.city
                    Sort Method: quicksort  Memory: 26kB
                    Buffers: shared hit=1398
                    Worker 0:  Sort Method: quicksort  Memory: 26kB
                    ->  Partial HashAggregate  (cost=4044.14..4044.27 rows=10 width=47) (actual time=19.680..19.682 rows=10 loops=2)
                          Group Key: c.city
                          Batches: 1  Memory Usage: 24kB
                          Buffers: shared hit=1390
                          Worker 0:  Batches: 1  Memory Usage: 24kB
                          ->  Hash Join  (cost=61.00..3179.02 rows=115349 width=14) (actual time=0.211..11.863 rows=98000 loops=2)
                                Hash Cond: (o.customer_id = c.id)
                                Buffers: shared hit=1390
                                ->  Parallel Seq Scan on orders o  (cost=0.00..2814.59 rows=115349 width=11) (actual time=0.004..4.455 rows=98000 loops=2)
                                      Filter: (status = 'paid'::text)
                                      Rows Removed by Filter: 2000
                                      Buffers: shared hit=1344
                                ->  Hash  (cost=36.00..36.00 rows=2000 width=11) (actual time=0.198..0.198 rows=2000 loops=2)
                                      Buckets: 2048  Batches: 1  Memory Usage: 102kB
                                      Buffers: shared hit=32
                                      ->  Seq Scan on customers c  (cost=0.00..36.00 rows=2000 width=11) (actual time=0.029..0.113 rows=2000 loops=2)
                                            Buffers: shared hit=32
Planning:
  Buffers: shared hit=113 read=7
Planning Time: 0.719 ms
Execution Time: 22.416 ms`,
  plain: `Finalize GroupAggregate  (cost=4764.75..4766.05 rows=10 width=15)
  Group Key: c.city
  ->  Gather Merge  (cost=4764.75..4765.90 rows=10 width=15)
        Workers Planned: 1
        ->  Sort  (cost=3764.74..3764.76 rows=10 width=15)
              Sort Key: c.city
              ->  Partial HashAggregate  (cost=3764.47..3764.57 rows=10 width=15)
                    Group Key: c.city
                    ->  Hash Join  (cost=61.00..3182.02 rows=116490 width=7)
                          Hash Cond: (o.customer_id = c.id)
                          ->  Parallel Seq Scan on orders o  (cost=0.00..2814.59 rows=116490 width=4)
                                Filter: (status <> 'cancelled'::text)
                          ->  Hash  (cost=36.00..36.00 rows=2000 width=11)
                                ->  Seq Scan on customers c  (cost=0.00..36.00 rows=2000 width=11)`,
  spillLimit: `Limit  (cost=33259.64..33259.65 rows=5 width=20) (actual time=28.579..28.580 rows=5 loops=1)
  Buffers: shared hit=1344
  ->  Sort  (cost=33259.64..33759.64 rows=200000 width=20) (actual time=28.579..28.579 rows=5 loops=1)
        Sort Key: orders.total DESC, orders.status
        Sort Method: top-N heapsort  Memory: 25kB
        Buffers: shared hit=1344
        ->  Seq Scan on orders  (cost=0.00..3344.00 rows=200000 width=20) (actual time=0.002..5.353 rows=200000 loops=1)
              Buffers: shared hit=1344
Planning:
  Buffers: shared hit=3
Planning Time: 0.019 ms
Execution Time: 28.594 ms`,
  cteSub: `Limit  (cost=7688.01..8154.18 rows=20 width=36) (actual time=31.900..32.295 rows=20 loops=1)
  Buffers: shared hit=2054 read=4, temp written=382
  CTE big
    ->  Seq Scan on orders  (cost=0.00..3844.00 rows=199380 width=20) (actual time=0.034..6.091 rows=101333 loops=1)
          Filter: (total > '1000'::numeric)
          Rows Removed by Filter: 666
          Buffers: shared hit=654
  InitPlan 3 (returns $2)
    ->  Aggregate  (cost=3844.00..3844.01 rows=1 width=32) (actual time=13.502..13.502 rows=1 loops=1)
          Buffers: shared hit=1344
          ->  Seq Scan on orders orders_1  (cost=0.00..3344.00 rows=200000 width=7) (actual time=0.001..5.406 rows=200000 loops=1)
                Buffers: shared hit=1344
  ->  CTE Scan on big b  (cost=0.00..7738.44 rows=332 width=36) (actual time=31.899..32.293 rows=20 loops=1)
        Filter: ((total > $2) AND (status = 'open'::text))
        Rows Removed by Filter: 101313
        Buffers: shared hit=2054 read=4, temp written=382
        SubPlan 2
          ->  Index Scan using customers_pkey on customers c  (cost=0.28..8.29 rows=1 width=7) (actual time=0.002..0.002 rows=1 loops=20)
                Index Cond: (id = b.customer_id)
                Buffers: shared hit=56 read=4
Planning:
  Buffers: shared hit=3
Planning Time: 0.056 ms
Execution Time: 33.208 ms`,
  misestimate: `Seq Scan on orders  (cost=0.00..5344.00 rows=5 width=20) (actual time=0.002..10.885 rows=98000 loops=1)
  Filter: (((status || ''::text) = 'paid'::text) AND ((id % 2) = 0))
  Rows Removed by Filter: 102000
  Buffers: shared hit=1344
Planning Time: 0.020 ms
Execution Time: 12.575 ms`,
  never: `Nested Loop  (cost=0.42..49.44 rows=1 width=31) (actual time=0.066..0.066 rows=0 loops=1)
  Buffers: shared hit=16
  ->  Seq Scan on customers c  (cost=0.00..41.00 rows=1 width=11) (actual time=0.065..0.065 rows=0 loops=1)
        Filter: (city = 'nowhere -> x  (cost=1'::text)
        Rows Removed by Filter: 2000
        Buffers: shared hit=16
  ->  Index Scan using orders_pkey on orders o  (cost=0.42..8.44 rows=1 width=20) (never executed)
        Index Cond: (id = c.id)
Planning:
  Buffers: shared hit=11 read=3
Planning Time: 0.070 ms
Execution Time: 0.071 ms`,
  multiline: `Seq Scan on customers  (cost=0.00..41.00 rows=1 width=11)
  Filter: (city = 'a
b  (x)'::text)`,
  delete: `Delete on customers  (cost=0.28..8.29 rows=0 width=0)
  ->  Index Scan using customers_pkey on customers  (cost=0.28..8.29 rows=1 width=6)
        Index Cond: (id = 3)`,
};
